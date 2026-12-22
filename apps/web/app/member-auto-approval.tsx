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
    <header><div><h3>신규 가입 자동 승인</h3>
      {savedPolicy&&<small className="account-role-detail">현재 적용: {savedPolicy.enabled?'켜짐':'꺼짐'}</small>}</div>
      {policy&&<div className="member-approval-actions">
        {dirty&&savedPolicy&&<button type="button" disabled={busy} onClick={()=>{setPolicy(savedPolicy);draftRef.current=undefined;setError('');setMessage('');}}>변경 취소</button>}
        <button type="button" className="primary" disabled={busy||!dirty||(policy.enabled&&!policy.spaces.length)} onClick={()=>void save()}>자동 승인 설정 저장</button>
      </div>}
    </header>
    {error&&<p role="alert">{error}</p>}
    {policy?<fieldset disabled={busy}>
      <SettingSwitch label="모든 신규 Google 계정 자동 승인"
        description="켜면 처음 로그인하는 Google 계정에 아래 팀 공간과 드라이브 권한을 부여합니다. 기존 승인 대기·정지 계정은 기존 상태가 유지됩니다."
        checked={policy.enabled} onChange={e=>{setPolicy({...policy,enabled:e.target.checked});setMessage('');}}/>
      {dirty&&<p className="member-approval-warning" role="status">아직 저장하지 않은 변경입니다. 상단 저장 버튼을 누르면 운영 설정에 반영됩니다.</p>}
      {policy.enabled&&!policy.spaces.length&&<p className="member-approval-warning">자동 승인할 팀 공간을 선택해야 저장할 수 있습니다.</p>}
      {policy.enabled&&<p className="member-approval-warning" role="note">공개 로그인 화면에서 가입하는 모든 신규 Google 계정이 선택된 권한을 받습니다.</p>}
      <h4>기본 접근 가능 팀 공간</h4>
      {policy.catalog.map(space=>{
        const selected=policy.spaces.find(s=>s.spaceId===space.spaceId);
        return <div key={space.spaceId} className="member-policy-space">
          <SettingSwitch label={space.name+' 공간 접근'} description="자동 승인된 신규 멤버에게 이 팀 공간의 멤버십을 부여합니다."
            checked={!!selected} onChange={e=>selectSpace(space,e.target.checked)}/>
          {selected&&<div className="member-policy-details">
            <label>팀 공간 역할 <select className="form-select" aria-label={space.name+' 팀 공간 역할'}
              value={selected.role} onChange={e=>setRole(space.spaceId,e.target.value as Role)}>
              <option value="viewer">조회자</option><option value="editor">편집자</option><option value="admin">팀 관리자</option>
            </select></label>
            <p className="account-role-detail">팀 관리자는 해당 팀 저장소를 관리할 수 있습니다. 서비스 운영자 권한은 별도 설정합니다.</p>
            <section className="account-drive-permissions">
              <DrivePermissionTable roots={selected.drives} allowWrites={selected.role!=='viewer'}
                onChange={(id,key,enabled)=>setDrive(space.spaceId,id,key,enabled)}/>
            </section>
            <SettingSwitch label={space.name+' 휴지통 비우기 권한'} description="삭제를 허용한 드라이브의 휴지통에서 영구 삭제할 수 있습니다."
              checked={selected.role==='admin'||selected.purge} disabled={selected.role!=='editor'}
              onChange={e=>updateSpace(space.spaceId,s=>({...s,purge:e.target.checked}))}/>
          </div>}
        </div>;
      })}
      {message&&<span role="status">{message}</span>}
    </fieldset>:!error&&<p role="status">자동 승인 설정을 불러오는 중…</p>}
  </section>;
}
