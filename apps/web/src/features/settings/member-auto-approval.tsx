import {useEffect,useState} from 'react';
import {api,post} from '../../shared/api/drive-api';
import {useDriveLocale} from '../../shared/i18n/drive-language';

type Account={id:string;email:string;status:string};
type Inbox={spaces:{id:number;name:string}[];invites:{id:string;recipient:string;name:string;expires_at:string}[]};
export function TeamInvites({accounts,userId}:{accounts?:Account[];userId:string}){
  const {label}=useDriveLocale();
  const path=accounts?'admin/team-invites':'team-invites';
  const [data,setData]=useState<Inbox>({spaces:[],invites:[]});
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [recipient,target]=useState('');
  const [space,select]=useState('');
  useEffect(()=>{
    let live=true;
    const load=()=>api(path).then(d=>{if(live){setData(d);setError('')}}).catch(e=>{if(live)setError(e.message)});
    void load();
    window.addEventListener('focus',load);
    return ()=>{live=false;window.removeEventListener('focus',load)};
  },[path,userId]);
  async function submit(id?:string,accept=false){
    if(busy)return;
    setBusy(true);setError('');
    try{
      await post(id?path+'/'+id:path,id?{accept}:{recipient,space:Number(space)});
      if(accept){window.location.reload();return}
      setData(await api(path));
      target('');select('');
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  if(!accounts&&!data.invites.length&&!error)return null;
  return <section className="operation-block" style={accounts?undefined:{position:'fixed',bottom:20,right:16,zIndex:90,width:'min(400px,92vw)',maxHeight:'60vh',overflow:'auto',padding:20,borderRadius:16,background:'Canvas',color:'CanvasText',boxShadow:'0 6px 30px #0003'}}>
    <h3>{label('팀 초대','Team invitations')}</h3>
    <p>{accounts?label('가입한 사용자에게 7일간 유효한 초대를 보냅니다. 수락 후 드라이브 권한을 지정하세요.','Invite a registered user for seven days. Assign drive permissions after acceptance.'):label('수락하면 팀에 참여합니다. 개인 파일과 메일은 공유되지 않습니다.','Accept to join. Your personal files and mail remain private.')}</p>
    {accounts&&<div style={{display:'flex',flexWrap:'wrap',gap:10}}>
      <select className="form-select" aria-label={label('계정','Account')} value={recipient} onChange={e=>target(e.target.value)}>
        <option value="">{label('계정 선택','Choose account')}</option>
        {accounts.filter(a=>a.status==='active'&&a.id!==userId).map(a=><option key={a.id} value={a.id}>{a.email}</option>)}
      </select>
      <select className="form-select" aria-label={label('팀','Team')} value={space} onChange={e=>select(e.target.value)}>
        <option value="">{label('팀 선택','Choose team')}</option>
        {data.spaces.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      <button className="primary" type="button" disabled={busy||!recipient||!space} onClick={()=>void submit()}>{label('앱에서 초대','Invite in app')}</button>
    </div>}
    {data.invites.map(i=><div key={i.id} style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',marginTop:12}}>
      <strong>{i.name}</strong>{accounts?.find(a=>a.id===i.recipient)?.email}
      <small>{label('만료','Expires')} {new Date(i.expires_at).toLocaleDateString()}</small>
      {!accounts&&<button type="button" className="primary" disabled={busy} onClick={()=>void submit(i.id,true)}>{label('수락','Accept')}</button>}
      <button type="button" disabled={busy} onClick={()=>void submit(i.id)}>{accounts?label('초대 취소','Revoke'):label('거절','Decline')}</button>
    </div>)}
    {error&&<p role="alert">{error}</p>}
  </section>
}
