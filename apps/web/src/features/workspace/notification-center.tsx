import {useEffect,useId,useRef,useState} from 'react';
import {Bell,TriangleAlert,UsersRound,X,RefreshCw} from 'lucide-react';
import {api} from '../../shared/api/drive-api';
import {useDriveLocale} from '../../shared/i18n/drive-language';

type BackupStatus={startedAt:string;outcome:string};
type DriveNotice={id:string;provider:string;rootName:string|null;auth:{state:'expiring'|'reauth_required';expiresAt:string|null}};

function acknowledgedAt(key:string){
  try{
    const value=Number(localStorage.getItem(key));
    return Number.isFinite(value)?value:0;
  }catch{return 0;}
}

export function NotificationCenter({accountId,pendingCount,onOpenMembers,onOpenBackup,onOpenDrive,canManage=true,visible=true}:{
  accountId:string;pendingCount:number;onOpenMembers:()=>void;onOpenBackup:()=>void;visible?:boolean;canManage?:boolean;onOpenDrive?:(id:string)=>void;
}){
  const {label}=useDriveLocale();
  const key='cibo.backup.acknowledged.'+accountId;
  const [acknowledged,setAcknowledged]=useState(0);
  const [failure,setFailure]=useState(0);
  const [driveNotices,setDriveNotices]=useState<DriveNotice[]>([]);
  const [open,setOpen]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const panelId=useId();
  useEffect(()=>{
    setAcknowledged(acknowledgedAt(key));
    function sync(event:StorageEvent){
      if(event.key===key||event.key===null)
        setAcknowledged(previous=>Math.max(previous,acknowledgedAt(key)));
    }
    window.addEventListener('storage',sync);
    return ()=>window.removeEventListener('storage',sync);
  },[key]);

  useEffect(()=>{
    if(!canManage)return;
    const controller=new AbortController();
    let latest=0,timer:ReturnType<typeof setTimeout>|undefined;
    async function refresh(){
      try{
        const {status}:{status:BackupStatus|null}=await api('admin/backup',{signal:controller.signal});
        if(controller.signal.aborted)return;
        const time=status?Date.parse(status.startedAt):0;
        if(!Number.isFinite(time)||time<latest)return;
        latest=time;
        if(status?.outcome!=='running')setFailure(status?.outcome==='failed'?time:0);
      }catch{/* Keep the last observed warning during a temporary network error. */}
      finally{if(!controller.signal.aborted)timer=setTimeout(refresh,60_000);}
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[accountId,canManage]);

  useEffect(()=>{
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;let checking=false;
    async function refresh(){
      if(checking||controller.signal.aborted)return;checking=true;clearTimeout(timer);
      try{const data:DriveNotice[]=await api('personal-drives/auth-notices',{signal:controller.signal});if(!controller.signal.aborted)setDriveNotices(data);}
      catch{/* Keep the latest verified notices. */}
      finally{checking=false;if(!controller.signal.aborted)timer=setTimeout(refresh,60000);}
    }
    void refresh();window.addEventListener('focus',refresh);window.addEventListener('cibo-personal-auth-changed',refresh);
    return()=>{controller.abort();clearTimeout(timer);window.removeEventListener('focus',refresh);window.removeEventListener('cibo-personal-auth-changed',refresh);};
  },[accountId]);
  useEffect(()=>{
    if(!visible)setOpen(false);
  },[visible]);
  useEffect(()=>{
    if(!open)return;
    function outside(event:PointerEvent | FocusEvent){
      if(event.target instanceof Node&&!root.current?.contains(event.target))setOpen(false);
    }
    document.addEventListener('pointerdown',outside);
    document.addEventListener('focusin',outside);
    return ()=>{
      document.removeEventListener('pointerdown',outside);
      document.removeEventListener('focusin',outside);
    };
  },[open]);

  const backupUnread=canManage&&failure>acknowledged;
  const count=(canManage?pendingCount:0)+(backupUnread?1:0)+driveNotices.length;
  function acknowledgeBackup(){
    const latest=Math.max(failure,acknowledgedAt(key));
    setAcknowledged(latest);
    try{localStorage.setItem(key,String(latest));}catch{}
  }
  const countText=label(count+'건의 확인할 알림',count+(count===1?' unread notification':' unread notifications'));
  function close(focus=false){
    setOpen(false);
    if(focus)trigger.current?.focus();
  }
  if(!visible)return null;
  return <div ref={root} className="notification-center" onKeyDown={event=>{
    if(event.key==='Escape'&&open){event.preventDefault();event.stopPropagation();close(true);}
  }}>
    <button ref={trigger} type="button" className="notification-bell" aria-label={label('알림','Notifications')}
      aria-expanded={open} aria-controls={open?panelId:undefined} aria-describedby={panelId+'-count'} title={label('알림','Notifications')+' '+count} onClick={()=>setOpen(!open)}>
      <Bell size={20} aria-hidden="true"/>
      {count>0&&<span className="notification-badge" aria-hidden="true">{Math.min(count,99)}{count>99?'+':''}</span>}
    </button>
    <span id={panelId+'-count'} className="notification-sr">{countText}</span>
    {open&&<section id={panelId} className="notification-popover" aria-label={label('알림 목록','Notification list')}>
      <header><div><h2>{label('알림','Notifications')}</h2><small>{countText}</small></div>
        <button type="button" className="icon" aria-label={label('알림 닫기','Close notifications')} onClick={()=>close(true)}><X size={18}/></button></header>
      {!count&&<p className="notification-empty">{label('확인할 새 알림이 없습니다.','You’re all caught up.')}</p>}
      {canManage&&pendingCount>0&&<section className="notification-item" aria-label={label('멤버 승인 알림','Member approval notification')}>
        <UsersRound size={19} aria-hidden="true"/>
        <div><strong>{label('승인 대기 멤버','Pending members')} {pendingCount}{label('명','')}</strong><p>{label('새 가입 요청의 권한을 검토하세요.','Review access for new signup requests.')}</p>
        <button type="button" onClick={()=>{close();onOpenMembers();}}>{label('승인 검토','Review requests')}</button></div>
      </section>}
      {driveNotices.map(item=><section key={item.id} className="notification-item" aria-label={label('개인 드라이브 인증 알림','Personal drive authentication reminder')}>
        <RefreshCw size={19} aria-hidden="true"/><div><strong>{item.provider==='google'?'Google Drive':item.provider==='onedrive'?'OneDrive':'MYBOX'}{item.rootName?' · '+item.rootName:''}</strong>
          <p>{item.auth.state==='expiring'?label('7일 이내 인증 만료 예정','Authentication expires within 7 days'):label('인증 갱신이 필요합니다.','Authentication needs renewal.')}</p>
          {item.auth.expiresAt&&<time dateTime={item.auth.expiresAt}>{new Date(item.auth.expiresAt).toLocaleString(label('ko-KR','en-US'))}</time>}
          {onOpenDrive&&<button type="button" onClick={()=>{close();onOpenDrive(item.id);}}>{label('인증 갱신','Renew authentication')}</button>}</div>
      </section>)}
      {backupUnread&&<section className="notification-item" aria-label={label('백업 알림','Backup notification')}>
        <TriangleAlert size={19} aria-hidden="true"/><div role="alert">
          <strong>{label('서버 백업에 실패했습니다.','Server backup failed.')}</strong>
          <time dateTime={new Date(failure).toISOString()}>{new Date(failure).toLocaleString(label('ko-KR','en-US'),{timeZone:'Asia/Seoul'})} KST</time>
          <div className="notification-item-actions">
            <button type="button" onClick={()=>{acknowledgeBackup();close();onOpenBackup();}}>{label('백업 및 복구','Backup and recovery')}</button>
            <button type="button" onClick={acknowledgeBackup}>{label('확인','Acknowledge')}</button>
          </div>
        </div>
      </section>}
    </section>}
  </div>;
}
