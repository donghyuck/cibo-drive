import {TeamRoleHelp} from './member-role-help';
import {Dropdown} from './ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from './drive-language';
import {useEffect,useState} from 'react';
import {api,post} from './drive-api';
import {SettingSwitch} from './setting-switch';
import {DrivePermissionTable,type DrivePermission,type DrivePermissionKey} from './member-permissions';

type Role = 'viewer'|'editor'|'admin';
type SpaceCatalog = {spaceId:number;name:string;drives:Pick<DrivePermission,'storageId'|'name'|'provider'>[]};
type SpacePermission = {spaceId:number;role:Role;purge:boolean;drives:DrivePermission[]};
type Policy = {enabled:boolean;revision:number;spaces:SpacePermission[];catalog:SpaceCatalog[]};
export type AutoApprovalDraft = {accountId:string;policy:Policy};
const editable=(policy:Policy)=>JSON.stringify({enabled:policy.enabled,spaces:policy.spaces});
function normalize(policy:Policy):Policy {
  return {...policy,spaces:policy.spaces.filter(s=>policy.catalog.some(c=>c.spaceId===s.spaceId)).map(space=>{
    const registered=policy.catalog.find(c=>c.spaceId===space.spaceId)!;
    return {...space,drives:registered.drives.map(root=>({
      read:false,create:false,update:false,delete:false,...space.drives.find(d=>d.storageId===root.storageId),...root,
    }))};
  })};
}
export function MemberAutoApprovalSettings({accountId,draftRef}:{accountId:string;draftRef:{current:AutoApprovalDraft|undefined}}) {
  const {t:localizedUi}=useUiLocale();

  const [policy,setPolicy]=useState<Policy>();
  const [savedPolicy,setSavedPolicy]=useState<Policy>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [message,setMessage]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    api('admin/member-auto-approval',{signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return;
      const saved=normalize(result);
      setSavedPolicy(saved);
      const draft=draftRef.current;
      if(draft?.accountId===accountId&&draft.policy.revision===saved.revision){
        setPolicy(normalize({...draft.policy,catalog:saved.catalog}));
        setMessage('저장하지 않은 설정을 복원했습니다.');
      }else{
        draftRef.current=undefined;
        setPolicy(saved);
      }
    }).catch(e=>{
      if(!controller.signal.aborted) setError(e.message);
    });
    return ()=>controller.abort();
  },[accountId,draftRef]);
  const dirty=!!policy&&!!savedPolicy&&editable(policy)!==editable(savedPolicy);
  useEffect(()=>{
    if(!policy||!savedPolicy)return;
    draftRef.current=dirty?{accountId,policy}:undefined;
  },[accountId,draftRef,dirty,policy,savedPolicy]);
  function updateSpace(id:number,change:(space:SpacePermission)=>SpacePermission){
    setPolicy(current=>current&&({...current,spaces:current.spaces.map(space=>space.spaceId===id?change(space):space)}));
    setMessage('');
  }
  function selectSpace(space:SpaceCatalog,enabled:boolean){
    setPolicy(current=>current&&({...current,spaces:enabled?[...current.spaces,{
      spaceId:space.spaceId,role:'viewer',purge:false,
      drives:space.drives.map(root=>({...root,read:false,create:false,update:false,delete:false})),
    }]:current.spaces.filter(s=>s.spaceId!==space.spaceId)}));
    setMessage('');
  }
  function setRole(id:number,role:Role){
    updateSpace(id,space=>({...space,role,purge:role==='admin'||(role==='editor'&&space.purge),
      drives:role==='viewer'?space.drives.map(d=>({...d,create:false,update:false,delete:false})):space.drives}));
  }
  function setDrive(id:number,storageId:number,key:DrivePermissionKey,enabled:boolean){
    updateSpace(id,space=>({...space,drives:space.drives.map(root=>root.storageId===storageId?
      {...root,[key]:enabled,...(key==='read'&&!enabled?{create:false,update:false,delete:false}:{})}:root)}));
  }
  async function save(){
    if(!policy||busy) return;
    setBusy(true);setError('');setMessage('');
    try{
      const saved=await post('admin/member-auto-approval',{
        enabled:policy.enabled,revision:policy.revision,
        spaces:policy.spaces.map(({spaceId,role,purge,drives})=>({spaceId,role,purge,
          drives:drives.map(({storageId,read,create,update,delete:remove})=>({storageId,read,create,update,delete:remove}))})),
      });
      const confirmed=normalize(saved);
      const draft=draftRef.current;
      if(draft?.accountId===accountId&&draft.policy.revision===policy.revision&&editable(draft.policy)===editable(policy))draftRef.current=undefined;
      setSavedPolicy(confirmed);setPolicy(confirmed);setMessage('자동 승인 설정을 저장했습니다.');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <section className="operation-block member-auto-approval">
    <header><div><h3><LocalizedUiText id="ui.automatic-approval-for-signups"/></h3>
      {savedPolicy&&<small className="account-role-detail"><LocalizedUiText id="ui.currently-applied"/> {savedPolicy.enabled?localizedUi("ui.on"):localizedUi("ui.off")}</small>}</div>
      {policy&&<div className="member-approval-actions">
        {dirty&&savedPolicy&&<button type="button" disabled={busy} onClick={()=>{setPolicy(savedPolicy);draftRef.current=undefined;setError('');setMessage('');}}><LocalizedUiText id="ui.discard-changes"/></button>}
        <button type="button" className="primary" disabled={busy||!dirty||(policy.enabled&&!policy.spaces.length)} onClick={()=>void save()}><LocalizedUiText id="ui.save-automatic-approval-settings"/></button>
      </div>}
    </header>
    {error&&<p role="alert"><UiMessage text={error}/></p>}
    {policy?<fieldset disabled={busy}>
      <SettingSwitch label={localizedUi("ui.automatically-approve-all-new-google-accounts")}
        description={localizedUi("ui.when-enabled-first-time-google-accounts")}
        checked={policy.enabled} onChange={e=>{setPolicy({...policy,enabled:e.target.checked});setMessage('');}}/>
      {dirty&&<p className="member-approval-warning" role="status"><LocalizedUiText id="ui.changes-have-not-been-saved-select"/></p>}
      {policy.enabled&&!policy.spaces.length&&<p className="member-approval-warning"><LocalizedUiText id="ui.select-a-team-workspace-for-automatic"/></p>}
      {policy.enabled&&<p className="member-approval-warning" role="note"><LocalizedUiText id="ui.all-new-google-accounts-signing-up"/></p>}
      <h4><LocalizedUiText id="ui.default-accessible-team-workspaces"/></h4>
      {policy.catalog.map(space=>{
        const selected=policy.spaces.find(s=>s.spaceId===space.spaceId);
        return <div key={space.spaceId} className="member-policy-space">
          <SettingSwitch label={space.name+localizedUi("ui.workspace-access")} description={localizedUi("ui.grant-automatically-approved-members-membership-in")}
            checked={!!selected} onChange={e=>selectSpace(space,e.target.checked)}/>
          {selected&&<div className="member-policy-details">
            <label><LocalizedUiText id="ui.workspace-role"/> <Dropdown className="form-select" aria-label={space.name+localizedUi("ui.workspace-role-2")}
              aria-describedby={'auto-team-role-'+space.spaceId} value={selected.role} onChange={e=>setRole(space.spaceId,e.target.value as Role)}>
              <option value="viewer"><LocalizedUiText id="ui.viewer"/></option><option value="editor"><LocalizedUiText id="ui.editor"/></option><option value="admin"><LocalizedUiText id="ui.team-administrator"/></option>
            </Dropdown></label>
            <TeamRoleHelp id={'auto-team-role-'+space.spaceId} role={selected.role}/>
            <section className="account-drive-permissions">
              <DrivePermissionTable roots={selected.drives} allowWrites={selected.role!=='viewer'}
                onChange={(id,key,enabled)=>setDrive(space.spaceId,id,key,enabled)}/>
            </section>
            <SettingSwitch label={space.name+localizedUi("ui.empty-trash-permission-2")} description={localizedUi("ui.permanently-delete-items-from-trash-in")}
              checked={selected.role==='admin'||selected.purge} disabled={selected.role!=='editor'}
              onChange={e=>updateSpace(space.spaceId,s=>({...s,purge:e.target.checked}))}/>
          </div>}
        </div>;
      })}
      {message&&<span role="status"><UiMessage text={message}/></span>}
    </fieldset>:!error&&<p role="status"><LocalizedUiText id="ui.loading-automatic-approval-settings"/></p>}
  </section>;
}
