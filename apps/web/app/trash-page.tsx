import {useListLayout} from './list-controls';
import {FileLayoutSwitch} from './workspace-buttons';
import {usePage} from './list-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from './drive-language';
import { ContentSkeleton } from './content-skeleton';
import { ArrowLeft, FileText, Folder, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from './drive-api';
import type { DriveItem } from './entry-tools';
import { TrashPurge } from './trash-purge';
import { WorkspaceHero } from './workspace-hero';

export function TrashPage({canPurge,writable,refreshKey,restore,onPurged,onBack}: {
  canPurge: boolean;
  writable: boolean;
  refreshKey: number;
  restore: (item: DriveItem) => void;
  onPurged: () => void;
  onBack: () => void;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const heading = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<'team'|'onedrive'>('team');
  const [items,setItems] = useState<DriveItem[]>([]);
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
  },[refreshKey,purged,reload,view]);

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
      <button type="button" aria-pressed={view === 'onedrive'} onClick={() => {setTarget(null); setView('onedrive');}}><LocalizedUiText id="ui.personal-onedrive"/></button>
    </div>
    {view==='team' && !target && <div className="trash-actions">
      <button type="button" className="icon" aria-label={localizedUi("ui.refresh-trash")} title={localizedUi("ui.refresh-trash")} disabled={loading} onClick={()=>setReload(n=>n+1)}><RefreshCw size={16} aria-hidden /></button>
        {canPurge && !loading && !error && items.length>0 &&
          <button type="button" onClick={()=>setTarget({name:'이 공간의 휴지통 전체'})}><Trash2 size={17} aria-hidden /><LocalizedUiText id="ui.empty-trash"/></button>}
    </div>}
    </div>
    {view === 'onedrive' ? <PersonalOneDriveTrash /> : target && canPurge ? <div className="trash-surface">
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
            {writable && <button type="button" aria-label={item.name+localizedUi("ui.restore-2")} onClick={()=>restore(item)}>
              <RotateCcw size={16} aria-hidden /><LocalizedUiText id="ui.restore"/></button>}
            {canPurge && <button type="button" aria-label={item.name+localizedUi("ui.delete-selected-2")} onClick={()=>setTarget({id:item.id,name:item.name})}><LocalizedUiText id="ui.delete-selected"/></button>}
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
    <div className="trash-content"><PersonalOneDriveTrash /></div>
  </section>;
}

type OneDriveTrashItem = {id:string; name:string; folder:boolean; rootName:string; trashedAt:string};
type OneDriveTrashResult = {items:OneDriveTrashItem[]; nextOffset:number|null; partial:boolean};

function PersonalOneDriveTrash() {
  const {t:localizedUi,language}=useUiLocale();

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

    <p className="trash-personal-help"><LocalizedUiText id="ui.view-the-full-list-and-restore"/>{' '}
      <a href="https://onedrive.live.com/recycle" target="_blank" rel="noreferrer"><LocalizedUiText id="ui.open-onedrive-trash"/></a>
    </p>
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
