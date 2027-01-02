'use client';
import { createPortal } from 'react-dom';
import { IconButton,Dropdown,Button } from '../../shared/ui/ui-controls';
import { UiMessage,UiText as LocalizedUiText,useDriveLocale as useUiLocale,useDriveLocale } from '../../shared/i18n/drive-language';
import { AccountRoleHelp,TeamRoleHelp } from './member-role-help';

import { SettingSwitch } from '../../shared/ui/setting-switch';
import { DrivePermissionTable,type DrivePermission } from './member-permissions';
import { EditButton } from '../../shared/ui/workspace-buttons';
import { useAnchoredPopover } from '../../shared/ui/anchored-popover';
import { Ellipsis } from 'lucide-react';
import { post } from '../../shared/api/drive-api';
import { useId,useRef,useState } from 'react';

import { designPreview } from '../../shared/preferences';

export type Role = 'admin' | 'editor' | 'viewer';
export type Status = 'pending' | 'active' | 'suspended';
export type OtherSpace = {spaceId:number;name:string;access:boolean;role:Role;purge:boolean;rootAclEnabled:boolean;drives:DrivePermission[]};
export type Account = {
  id: string;
  email: string;
  picture?: string | null;
  role: Role;
  teamRole?:Role|null;
  service_role?: Role;
  teams?: { id: number; name: string }[];
  status: Status;
  onboarding_pending?:boolean;
  space_id: number | null;
  master?: boolean;
  withdrawUntil?:string|null;
  purge?: boolean;
  rootAclEnabled?: boolean;
  drivePermissions?: DrivePermission[];
  otherSpaces?: OtherSpace[];
};
export const accountRoles = { viewer: '조회자', editor: '편집자', admin: '관리자' };
export const accountStatuses = { pending: '승인 대기', active: '활성', suspended: '정지' };

export function CloseAccount({account,admin=false,before}:{account:Account;admin?:boolean;before?:()=>void}){
  const {label}=useDriveLocale();
  const modal=useRef<HTMLDialogElement>(null);
  const [email,setEmail]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const title=admin?label('계정 즉시 삭제','Delete account now'):label('회원 탈퇴','Close account');
  const protectedAccount=account.master||(account.service_role??account.role)==='admin'||account.teamRole==='admin';
  if(designPreview||protectedAccount)return null;
  return <>
    <button type="button" style={{color:'var(--danger, #d74646)'}} onClick={()=>{before?.();setEmail('');setError('');modal.current?.showModal()}}>{title}</button>
    {typeof document!=='undefined'&&createPortal(<dialog ref={modal} className="ux-dialog operation-editor" aria-label={title} onCancel={e=>{if(busy)e.preventDefault()}}>
      <form style={{display:'grid',gap:16,padding:22,maxWidth:'min(440px,80vw)',whiteSpace:'normal',textAlign:'left'}} onSubmit={async e=>{
        e.preventDefault();
        if(busy||email!==account.email)return;
        setBusy(true);
        try{
          await post(admin?'admin/accounts/'+account.id+'/delete':'me/withdraw',{email,id:account.id,action:admin?'delete':'withdraw'});
          window.location.replace('/');
        }catch(err){setError((err as Error).message);setBusy(false)}
      }}>
        <h2>{title}</h2>
        <strong style={{overflowWrap:'anywhere'}}>{account.email}</strong>
        <p>{admin?label('개인 설정과 연결 정보가 즉시 삭제됩니다. 30일 복구 기간이 적용되지 않으며 되돌릴 수 없습니다.','Personal settings and connections are permanently removed now. There is no recovery period.'):label('30일 안에 같은 Google 계정으로 로그인하면 개인 설정과 연결 정보를 복구할 수 있습니다. 이후에는 영구 삭제됩니다.','Sign in with the same Google account within 30 days to restore personal settings and connections. They are permanently removed after that.')}</p>
        <p>{label('모든 세션과 AI 접근 권한이 종료됩니다. 팀에 다시 참여하려면 초대가 필요합니다. 외부 원본 파일과 팀 자료·작업 이력은 유지됩니다.','Sessions and AI access end. A new invitation is required to rejoin a team. External files, team data and work history remain.')}</p>
        <label>{label('확인을 위해 위 이메일을 입력하세요.','Type the email above to confirm.')}
          <input type="email" required autoComplete="off" value={email} onChange={e=>setEmail(e.target.value)} style={{width:'100%',marginTop:8,padding:10}}/>
        </label>
        {error&&<p role="alert">{error}</p>}
        <footer style={{display:'flex',justifyContent:'flex-end',gap:12}}>
          <button type="button" disabled={busy} onClick={()=>modal.current?.close()}>{label('취소','Cancel')}</button>
          <button type="submit" className="primary" disabled={busy||email!==account.email}>{title}</button>
        </footer>
      </form>
    </dialog>,document.body)}
  </>;
}

export function AccountForm({
  account, checked, toggle, inspect, current,
  save,
}: {
  account: Account;
  checked:boolean; toggle:()=>void; inspect:()=>void; current:boolean;
  save: (a: Account) => Promise<void>;
}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  const {label}=useDriveLocale();
  const menu=useAnchoredPopover('end');
  function editAccount(){
    menu.close();
    set(account);
    setError('');
    dialog.current?.showModal();
  }
  const [a, set] = useState(account);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  function setDrivePermission(storageId:number, key:'read'|'create'|'update'|'delete', enabled:boolean) {
    set(current=>{
      const joined = !!current.space_id;
      const drivePermissions = current.drivePermissions?.map(root=>{
        const permission = joined ? root : {...root,read:false,create:false,update:false,delete:false};
        return root.storageId!==storageId ? permission : {
          ...permission,[key]:enabled,...(key==='read'&&!enabled?{create:false,update:false,delete:false}:{})
        };
      });
      return {...current,space_id:current.space_id??(key==='read'&&enabled?1:null),teamRole:key!=='read'&&enabled&&(current.teamRole??current.role)==='viewer'?'editor':current.teamRole,rootAclEnabled:true,drivePermissions};
    });
  }
  function updateOtherSpace(spaceId:number,update:(space:OtherSpace)=>OtherSpace){
    set(current=>({...current,otherSpaces:current.otherSpaces?.map(space=>space.spaceId===spaceId?update(space):space)}));
  }
  return (
    <tr data-inspected={current||undefined} data-catalog-selected={checked||undefined}>
      <td className="member-check"><input type="checkbox" checked={checked} onChange={toggle}
        aria-label={label(account.email+' 선택','Select '+account.email)}/></td>
      <th scope="row"><button type="button" className="member-name" onClick={inspect}>
        <span aria-hidden="true">{account.email.slice(0,1).toUpperCase()}</span>{account.email}
      </button></th>
      <td>{account.space_id?localize(accountRoles[account.teamRole??account.role]):account.status==='active'?label('개인 사용자','Personal user'):localizedUi("ui.unapproved")}{account.role==='admin'&&<small className="account-role-detail"><LocalizedUiText id="ui.service-operator"/></small>}{account.rootAclEnabled&&<small className="account-role-detail"><LocalizedUiText id="ui.drive-specific-permissions-applied"/></small>}</td>
      <td><span className="account-status" data-status={account.status}>{account.withdrawUntil?label('탈퇴 처리 중','Closing')+' · '+new Date(account.withdrawUntil).toLocaleDateString():localize(accountStatuses[account.status])}</span></td>
      <td>{account.space_id ? <><LocalizedUiText id="ui.allowed"/><small className="account-role-detail">{(account.drivePermissions?.filter(root=>root.read).length??0)+localizedUi("ui.drives-accessible")}</small></> : localizedUi("ui.not-allowed")}</td>
      <td>
        <div className="member-actions">
          {account.withdrawUntil?null:account.status==='pending'
            ? <Button className="primary" aria-label={account.email+localizedUi("ui.edit-permissions")} onClick={editAccount}><LocalizedUiText id="ui.review-approval"/></Button>
            : <EditButton label={account.email+localizedUi("ui.edit-permissions")} onClick={editAccount}/>}
          <IconButton label={account.email+' '+label('더보기','More')} ref={menu.trigger} aria-expanded={menu.open} popoverTarget={menu.id}><Ellipsis/></IconButton>
          <div id={menu.id} ref={menu.panel} popover="auto" className="choice-menu member-menu" onToggle={e=>menu.setOpen(e.newState==='open')}>
            <button type="button" onClick={()=>{menu.close();inspect()}}>{label('멤버 정보','Member details')}</button>
            {!account.withdrawUntil&&<button type="button" onClick={editAccount}>{label('권한 설정','Permissions')}</button>}
            <CloseAccount account={account} admin before={()=>menu.close()}/>
          </div>
        </div>
        <dialog className="ux-dialog operation-editor member-editor" ref={dialog} aria-labelledby={titleId}
          onCancel={event => { if (busy) event.preventDefault(); }}>
          <form onSubmit={async event => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setError('');
            try {
              await save(a);
              dialog.current?.close();
            } catch (error) {
              setError((error as Error).message);
            } finally {
              setBusy(false);
            }
          }}>
            <h3 id={titleId}><LocalizedUiText id="ui.edit-user-permissions"/></h3>
            <p className="account-editor-email">{a.email}</p>
            {error && <p role="alert"><UiMessage text={error}/></p>}
            <fieldset disabled={busy}>
      <label><LocalizedUiText id="ui.status"/>{' '}
        <Dropdown className="form-select"
          disabled={a.master}
          value={a.status}
          onChange={(e) => set({ ...a, status: e.target.value as Status })}
        >
          <option value="pending"><LocalizedUiText id="ui.awaiting-approval"/></option>
          <option value="active"><LocalizedUiText id="ui.active"/></option>
          <option value="suspended"><LocalizedUiText id="ui.suspended"/></option>
        </Dropdown>
      </label>
      <label><LocalizedUiText id="ui.default-account-role"/>{' '}
        <Dropdown className="form-select"
          disabled={a.master}
          aria-label={localizedUi("ui.default-account-role")} aria-describedby={titleId+'-account'}
          value={a.role}
          onChange={(e) => set({ ...a, role: e.target.value as Role })}
        >
          <option value="viewer"><LocalizedUiText id="ui.viewer"/></option>
          <option value="editor"><LocalizedUiText id="ui.editor"/></option>
          <option value="admin"><LocalizedUiText id="ui.administrator"/></option>
        </Dropdown>
      </label>
      <AccountRoleHelp id={titleId+'-account'} role={a.role}/>
      <label><LocalizedUiText id="ui.workspace-role"/><Dropdown className="form-select" aria-label={localizedUi("ui.workspace-role")} aria-describedby={titleId+'-team'} value={a.teamRole??a.role} disabled={a.master}
          onChange={e=>{const teamRole=e.target.value as Role;set(current=>({...current,teamRole,rootAclEnabled:true,
            drivePermissions:teamRole==='viewer'?current.drivePermissions?.map(root=>({...root,create:false,update:false,delete:false})):current.drivePermissions}));}}>
          <option value="viewer"><LocalizedUiText id="ui.viewer"/></option><option value="editor"><LocalizedUiText id="ui.editor"/></option><option value="admin"><LocalizedUiText id="ui.team-administrator"/></option>
        </Dropdown>
      </label>
      <TeamRoleHelp id={titleId+'-team'} role={a.teamRole??a.role} access={!!a.space_id}/>
      <SettingSwitch label={localizedUi("ui.team-workspace-access")} description={localizedUi("ui.approve-use-of-the-workspace-select")}
          disabled={!account.space_id} checked={!!a.space_id}
          onChange={(e) => set({ ...a, space_id: e.target.checked ? 1 : null })}
      />
      {!!account.space_id && !!a.drivePermissions?.length && <section className="account-drive-permissions">
        <h4><LocalizedUiText id="ui.access-and-permissions-by-team-drive"/></h4>
        <p><LocalizedUiText id="ui.allowing-access-enables-browsing-searching-and"/></p>
        <DrivePermissionTable roots={a.drivePermissions} active={!!a.space_id} onChange={setDrivePermission}/>
      </section>}
      <SettingSwitch label={localizedUi("ui.empty-trash-permission")}  description={localizedUi("ui.permanently-delete-files-and-folders-in")}
        disabled={!a.space_id || (a.teamRole??a.role) === 'admin'}
        checked={!!a.space_id && ((a.teamRole??a.role) === 'admin' || !!a.purge)}
        onChange={e=>set({...a,purge:e.target.checked})}/>
      {!!a.otherSpaces?.length && <section className="account-drive-permissions">
        <h4><LocalizedUiText id="ui.other-team-workspace-permissions"/></h4>
        {a.otherSpaces.map(space=><div className="member-policy-space" key={space.spaceId}>
          <SettingSwitch label={space.name+localizedUi("ui.workspace-access")} description={localizedUi("ui.configure-membership-and-access-in-this")}
            disabled={!account.otherSpaces?.find(s=>s.spaceId===space.spaceId)?.access} checked={space.access} onChange={e=>{const enabled=e.target.checked;updateOtherSpace(space.spaceId,current=>({...current,access:enabled}));}}/>
          {space.access&&<div className="member-policy-details">
            <label>{space.name} <LocalizedUiText id="ui.role"/> <Dropdown className="form-select" aria-label={space.name+localizedUi("ui.role-2")} aria-describedby={titleId+'-extra-'+space.spaceId} value={space.role}
              onChange={e=>{const role=e.target.value as Role;updateOtherSpace(space.spaceId,current=>({...current,role,purge:role==='admin'||(role==='editor'&&current.purge),rootAclEnabled:true,
                drives:role==='viewer'?current.drives.map(root=>({...root,create:false,update:false,delete:false})):current.drives}));}}>
              <option value="viewer"><LocalizedUiText id="ui.viewer"/></option><option value="editor"><LocalizedUiText id="ui.editor"/></option><option value="admin"><LocalizedUiText id="ui.team-administrator"/></option>
            </Dropdown></label>
            <TeamRoleHelp id={titleId+'-extra-'+space.spaceId} role={space.role}/>
            <DrivePermissionTable roots={space.drives} allowWrites={space.role!=='viewer'}
              onChange={(storageId,key,enabled)=>updateOtherSpace(space.spaceId,current=>({...current,rootAclEnabled:true,drives:current.drives.map(root=>root.storageId!==storageId?root:
                {...root,[key]:enabled,...(key==='read'&&!enabled?{create:false,update:false,delete:false}:{})})}))}/>
            <SettingSwitch label={space.name+localizedUi("ui.empty-trash-permission-2")} description={localizedUi("ui.empty-trash-in-drives-with-delete")}
              checked={space.role==='admin'||space.purge} disabled={space.role!=='editor'}
              onChange={e=>{const purge=e.target.checked;updateOtherSpace(space.spaceId,current=>({...current,purge}));}}/>
          </div>}
        </div>)}
      </section>}
            </fieldset>
            <footer>
              <button type="button" disabled={busy} onClick={()=>dialog.current?.close()}><LocalizedUiText id="ui.cancel"/></button>
              <button className="primary" disabled={busy}><LocalizedUiText id="ui.save"/></button>
            </footer>
          </form>
        </dialog>
      </td>
    </tr>
  );
}
