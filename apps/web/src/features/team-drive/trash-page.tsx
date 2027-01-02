import {useListLayout} from '../workspace/list-controls';
import {FileLayoutSwitch} from '../../shared/ui/workspace-buttons';
import {usePage} from '../workspace/list-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { ArrowLeft, ExternalLink, FileText, Folder, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../shared/api/drive-api';
import type { DriveItem } from './entry-tools';
import { TrashPurge } from './trash-purge';
import { WorkspaceHero } from '../workspace/workspace-hero';

export function TrashPage({canPurge,writable,refreshKey,restore,onPurged,onBack}: {
  canPurge: boolean;
  writable: boolean;
  refreshKey: number;
  restore: (item: DriveItem) => void;
  onPurged: () => void;
  onBack: () => void;
}) {
  const {t:localizedUi,language,label}=useUiLocale();

  const heading = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<'team'|'personal'>('team');
  const [items,setItems] = useState<(DriveItem & {canRestore?:boolean; canPurge?:boolean})[]>([]);
  const listing=usePage(items,view);
  const display=useListLayout('cibo.trash.layout');
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [target,setTarget] = useState<{id?:string;name:string} | null>(null);
  useEffect(()=>{
    if(!canPurge) setTarget(null);
  },[canPurge]);
  const [purged,setPurged] = useState(0);
  const [reload,setReload] = useState(0);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (view !== 'team') return;
    const controller = new AbortController();
    setError('');
    setLoading(true);
    void api('trash',{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setItems(result);})
      .catch((error:Error)=>{if (!controller.signal.aborted) setError(error.message);})
      .finally(()=>{if (!controller.signal.aborted) setLoading(false);});
    return () => controller.abort();
  },[refreshKey,purged,reload,view,canPurge,writable]);

  return <section className="trash-page" aria-labelledby="drive-trash-heading">
    <WorkspaceHero scene="trash" className="trash-heading">
      <div>
        <p><LocalizedUiText id="ui.drive-trash"/></p>
        <h1 id="drive-trash-heading" ref={heading} tabIndex={-1}><LocalizedUiText id="ui.trash"/></h1>
        <p>{view === 'team' ? (writable ? localizedUi("ui.review-and-restore-deleted-items") : localizedUi("ui.review-items-deleted-from-team-drives")) : localizedUi("ui.review-items-moved-from-cibo-drive")}</p>
      </div>
      <div className="trash-actions">
        <button type="button" onClick={onBack}><ArrowLeft size={17} aria-hidden /><LocalizedUiText id="ui.back-to-drive"/></button>
      </div>
    </WorkspaceHero>
    <div className="trash-content">
    <div className="trash-toolbar">
    {view==='team'&&<FileLayoutSwitch {...display}/>}
    <div className="plugin-switch segmented-control" role="group" aria-label={localizedUi("ui.view-trash")}>
      <button type="button" aria-pressed={view === 'team'} onClick={() => setView('team')}><LocalizedUiText id="ui.team-drives"/></button>
      <button type="button" aria-pressed={view === 'personal'} onClick={() => {setTarget(null); setView('personal');}}><LocalizedUiText id="ui.personal-storage"/></button>
    </div>
    {view==='team' && !target && <div className="trash-actions">
      <button type="button" className="icon" aria-label={localizedUi("ui.refresh-trash")} title={localizedUi("ui.refresh-trash")} disabled={loading} onClick={()=>setReload(n=>n+1)}><RefreshCw size={16} aria-hidden /></button>
        {canPurge && !loading && !error && items.length>0 && items.every(item=>item.canPurge!==false) &&
          <button type="button" onClick={()=>setTarget({name:'이 공간의 휴지통 전체'})}><Trash2 size={17} aria-hidden /><LocalizedUiText id="ui.empty-trash"/></button>}
    </div>}
    </div>
    {view==='team' && !target && <div className="trash-scope-help">
      <strong>{label('팀 드라이브 휴지통','Team drive trash')}</strong>
      <p>{label('휴지통으로 옮기려면 삭제 권한이, 원래 위치로 복원하려면 수정 권한이 필요합니다.', 'Moving items to trash requires Delete. Restoring items requires Edit on that drive.')}</p>
      <p>{canPurge ? label('삭제가 허용된 드라이브에서만 영구 삭제할 수 있습니다. 휴지통을 비우면 해당 항목의 이전 버전도 복구할 수 없습니다.', 'You can permanently delete items only on drives with Delete permission. Emptying trash also removes previous versions permanently.') : label('영구 삭제하려면 해당 드라이브의 삭제 권한과 팀의 휴지통 비우기 권한이 모두 필요합니다.', 'Permanent removal requires both Delete on the drive and Empty trash permission for the team.')}</p>
    </div>}
    {view === 'personal' ? <PersonalStorageTrash /> : target && canPurge ? <div className="trash-surface">
      <TrashPurge key={target.id ?? 'all'} target={target} cancel={()=>{
        setTarget(null);
        heading.current?.focus({preventScroll:true});
      }} done={() => {
        setTarget(null);
        setPurged(count=>count+1);
        onPurged();
        heading.current?.focus({preventScroll:true});
      }}/>
    </div> : error ? <div className="trash-surface">
      <p role="alert"><UiMessage text={error}/></p><button type="button" onClick={()=>setReload(value=>value+1)}><LocalizedUiText id="ui.reload"/></button>
    </div> : loading ? <ContentSkeleton label={localizedUi("ui.loading-trash")} /> : !items.length ?
      <EmptyTrash /> :
      <><ul className="trash-surface trash-list" data-collection={display.layout}>
        {listing.items.map(item=><li key={item.id}>
          <div className="trash-name">
            {item.folder ? <Folder size={19} aria-hidden /> : <FileText size={19} aria-hidden />}
            <div><strong>{item.name}</strong>{item.svn && <small><LocalizedUiText id="ui.pause-svn-sync"/></small>}
              {item.location?.length ? <small>{item.location.join(' / ')}</small> : null}
              {item.trashed_at && <small><LocalizedUiText id="ui.deleted"/> <time dateTime={item.trashed_at}>{new Date(item.trashed_at).toLocaleString(language)}</time></small>}
            </div>
          </div>
          <div className="trash-actions">
            {writable && item.canRestore!==false && <button type="button" aria-label={item.name+localizedUi("ui.restore-2")} onClick={()=>restore(item)}>
              <RotateCcw size={16} aria-hidden /><LocalizedUiText id="ui.restore"/></button>}
            {canPurge && item.canPurge!==false && <button type="button" aria-label={item.name+localizedUi("ui.delete-selected-2")} onClick={()=>setTarget({id:item.id,name:item.name})}><LocalizedUiText id="ui.delete-selected"/></button>}
          </div>
        </li>)}
      </ul>{listing.controls}</>}
    </div>
  </section>;
}

function EmptyTrash({personal=false}:{personal?:boolean}) {
  const {t:localizedUi,language}=useUiLocale();

  return <div className="trash-empty" role="status">
    <span><Trash2 size={28} strokeWidth={1.65} aria-hidden /></span>
    <h2>{personal ? localizedUi("ui.no-onedrive-items-to-display") : localizedUi("ui.trash-is-empty")}</h2>
    <p>{personal ? localizedUi("ui.only-items-moved-from-cibo-drive") : localizedUi("ui.files-and-folders-deleted-from-team")}</p>
  </div>;
}

export function PersonalTrashPage({onBack}: {onBack:()=>void}) {
  return <section className="trash-page" aria-labelledby="personal-trash-heading">
    <WorkspaceHero scene="trash" className="trash-heading">
      <h1 id="personal-trash-heading"><LocalizedUiText id="ui.trash"/></h1>
      <div className="trash-actions"><button type="button" onClick={onBack}><ArrowLeft size={17} aria-hidden /><LocalizedUiText id="ui.back-to-drive"/></button></div>
    </WorkspaceHero>
    <div className="trash-content"><PersonalStorageTrash /></div>
  </section>;
}

type Provider = 'google'|'onedrive'|'mybox';

function PersonalStorageTrash() {
  const {label,t}=useUiLocale();
  const [providers,setProviders]=useState<Set<Provider>>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    void api('personal-drives',{signal:controller.signal}).then(({connections}:{connections:{provider:Provider}[]})=>{
      if(!controller.signal.aborted) setProviders(new Set(connections.map(c=>c.provider)));
    }).catch((err:Error)=>{if(!controller.signal.aborted)setError(err.message)});
    return ()=>controller.abort();
  },[attempt]);
  if(error) return <div><p role="alert"><UiMessage text={error}/></p><button onClick={()=>retry(n=>n+1)}>{t('ui.reload')}</button></div>;
  if(!providers) return <ContentSkeleton label={t('ui.loading-trash')}/>;
  const services=[
    {id:'google',name:'Google Drive',url:'https://drive.google.com/drive/trash',action:label('Google Drive 휴지통 열기','Open Google Drive trash'),
      info:label('Google Drive에서 휴지통을 열어 삭제한 파일을 확인하고 복원하세요.', 'View and restore deleted files in Google Drive trash.')},
    {id:'onedrive',name:'OneDrive',url:'https://onedrive.live.com/recycle',action:t('ui.open-onedrive-trash'),
      info:label('아래에는 연결한 폴더에서 최근 30일 동안 Cibo Drive를 통해 삭제한 항목 중 휴지통에 남아 있는 항목만 표시됩니다. 전체 목록 확인과 복원은 OneDrive에서 하세요.', 'The list below shows items moved to trash from connected folders through Cibo Drive in the last 30 days and still in the recycle bin. Open OneDrive for the full list and recovery.')},
    {id:'mybox',name:'NAVER MYBOX',url:'https://mybox.naver.com/',action:label('MYBOX 열기','Open MYBOX'),
      info:label('MYBOX 웹 화면 왼쪽 아래에서 휴지통을 열어 확인하고 복원하세요.', 'On the MYBOX website, open Trash at the bottom left to review and restore items.')},
  ] as const;
  return <section aria-label={t('ui.personal-storage')} className="personal-trash-services">
    <div className="trash-scope-help">
      <strong>{t('ui.personal-storage')}</strong>
      <p>{label('팀 휴지통 권한은 개인 저장소에 적용되지 않습니다. 연결한 계정으로 각 서비스에서 복원하거나 영구 삭제하세요.', 'Team trash permissions do not apply to personal storage. Use the connected account in each service to restore or permanently delete items.')}</p>
    </div>
    {!providers.size && <p>{label('연결한 개인 저장소가 없습니다.','No personal storage connected.')}</p>}
    {services.filter(service=>providers.has(service.id)).map(service=><div className="trash-provider" key={service.id}>
      <div><strong>{service.name}</strong><p>{service.info}</p></div>
      <a href={service.url} target="_blank" rel="noopener noreferrer">{service.action}<ExternalLink size={15} aria-hidden/></a>
    </div>)}
    {providers.has('onedrive') && <PersonalOneDriveTrash/>}
  </section>;
}

type OneDriveTrashItem = {id:string; name:string; folder:boolean; rootName:string; trashedAt:string};
type OneDriveTrashResult = {items:OneDriveTrashItem[]; nextOffset:number|null; partial:boolean};

function PersonalOneDriveTrash() {
  const {t:localizedUi,language,label}=useUiLocale();

  const [items, setItems] = useState<OneDriveTrashItem[]>([]);
  const [next, setNext] = useState<number|null>(null);
  const [request, setRequest] = useState({offset:0});
  const [loading, setLoading] = useState(true);
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api('personal-drives/trash?offset=' + request.offset, {signal:controller.signal})
      .then((result:OneDriveTrashResult) => {
        if (controller.signal.aborted) return;
        setItems(previous=> request.offset === 0 ? result.items :
          [...new Map([...previous,...result.items].map(item=>[item.id,item])).values()]);
        setNext(result.nextOffset);
        setPartial(previous=>result.partial || (request.offset > 0 && previous));
      })
      .catch((failure:Error)=>{ if (!controller.signal.aborted) setError(failure.message); })
      .finally(()=>{ if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request]);

  return <section className="trash-surface" aria-label={localizedUi("ui.personal-onedrive-trash")}>

    <h2>{label('OneDrive 최근 삭제 기록','Recent OneDrive deletions')}</h2>
    {items.length > 0 && <ul className="trash-list">{items.map(item => <li key={item.id}>
      <div className="trash-name">
        {item.folder ? <Folder size={18} aria-hidden /> : <FileText size={18} aria-hidden />}
        <div><strong>{item.name}</strong><small>OneDrive · {item.rootName}</small>
          <small><LocalizedUiText id="ui.moved-at"/> <time dateTime={item.trashedAt}>{new Date(item.trashedAt).toLocaleString(language)}</time></small>
        </div>
      </div>
    </li>)}</ul>}
    {loading ? <ContentSkeleton label={localizedUi("ui.checking-onedrive-trash")} />
      : error ? <p role="alert"><UiMessage text={error}/> <button type="button" onClick={()=>setRequest({offset:request.offset})}><LocalizedUiText id="ui.reload"/></button></p>
      : <>{partial && <p role="status"><LocalizedUiText id="ui.could-not-verify-onedrive-status-for"/></p>}
        {!items.length && next === null && !partial && <EmptyTrash personal />}
        {next !== null && <button type="button" onClick={()=>setRequest({offset:next})}><LocalizedUiText id="ui.load-more"/></button>}</>}
  </section>;
}
