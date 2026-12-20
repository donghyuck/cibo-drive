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
  const heading = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<'team'|'onedrive'>('team');
  const [items,setItems] = useState<DriveItem[]>([]);
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [target,setTarget] = useState<{id?:string;name:string} | null>(null);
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
        <p>드라이브 / 휴지통</p>
        <h1 id="drive-trash-heading" ref={heading} tabIndex={-1}>휴지통</h1>
        <p>{view === 'team' ? (writable ? '삭제한 항목을 확인하고 복원할 수 있습니다.' : '팀 드라이브에서 삭제한 항목을 확인합니다.') : 'Cibo Drive에서 개인 OneDrive 휴지통으로 옮긴 항목을 확인합니다.'}</p>
      </div>
      <div className="trash-actions">
        <button type="button" onClick={onBack}><ArrowLeft size={17} aria-hidden />드라이브로 돌아가기</button>
      </div>
    </WorkspaceHero>
    <div className="trash-content">
    <div className="trash-toolbar">
    <div className="plugin-switch segmented-control" role="group" aria-label="휴지통 보기">
      <button type="button" aria-pressed={view === 'team'} onClick={() => setView('team')}>팀 드라이브</button>
      <button type="button" aria-pressed={view === 'onedrive'} onClick={() => {setTarget(null); setView('onedrive');}}>개인 OneDrive</button>
    </div>
    {view==='team' && !target && <div className="trash-actions">
      <button type="button" className="icon" aria-label="휴지통 새로고침" title="휴지통 새로고침" disabled={loading} onClick={()=>setReload(n=>n+1)}><RefreshCw size={16} aria-hidden /></button>
        {canPurge && !loading && !error && items.length>0 &&
          <button type="button" onClick={()=>setTarget({name:'이 공간의 휴지통 전체'})}><Trash2 size={17} aria-hidden />휴지통 비우기</button>}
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
      <p role="alert">{error}</p><button type="button" onClick={()=>setReload(value=>value+1)}>다시 불러오기</button>
    </div> : loading ? <ContentSkeleton label="휴지통을 불러오는 중…" /> : !items.length ?
      <EmptyTrash /> :
      <ul className="trash-surface trash-list">
        {items.map(item=><li key={item.id}>
          <div className="trash-name">
            {item.folder ? <Folder size={19} aria-hidden /> : <FileText size={19} aria-hidden />}
            <div><strong>{item.name}</strong>{item.svn && <small>SVN 동기화 일시 중지</small>}
              {item.location?.length ? <small>{item.location.join(' / ')}</small> : null}
              {item.trashed_at && <small>삭제일 <time dateTime={item.trashed_at}>{new Date(item.trashed_at).toLocaleString('ko-KR')}</time></small>}
            </div>
          </div>
          <div className="trash-actions">
            {writable && <button type="button" aria-label={item.name+' 복원'} onClick={()=>restore(item)}>
              <RotateCcw size={16} aria-hidden />복원
            </button>}
            {canPurge && <button type="button" aria-label={item.name+' 선택 삭제'} onClick={()=>setTarget({id:item.id,name:item.name})}>선택 삭제</button>}
          </div>
        </li>)}
      </ul>}
    </div>
  </section>;
}

function EmptyTrash({personal=false}:{personal?:boolean}) {
  return <div className="trash-empty" role="status">
    <span><Trash2 size={28} strokeWidth={1.65} aria-hidden /></span>
    <h2>{personal ? '표시할 OneDrive 항목이 없습니다.' : '휴지통이 비어 있습니다.'}</h2>
    <p>{personal ? 'Cibo Drive에서 OneDrive 휴지통으로 옮긴 항목만 표시됩니다.' : '팀 드라이브에서 삭제한 파일과 폴더가 여기에 표시됩니다.'}</p>
  </div>;
}

export function PersonalTrashPage({onBack}: {onBack:()=>void}) {
  return <section className="trash-page" aria-labelledby="personal-trash-heading">
    <WorkspaceHero scene="trash" className="trash-heading">
      <h1 id="personal-trash-heading">휴지통</h1>
      <div className="trash-actions"><button type="button" onClick={onBack}><ArrowLeft size={17} aria-hidden />드라이브로 돌아가기</button></div>
    </WorkspaceHero>
    <div className="trash-content"><PersonalOneDriveTrash /></div>
  </section>;
}

type OneDriveTrashItem = {id:string; name:string; folder:boolean; rootName:string; trashedAt:string};
type OneDriveTrashResult = {items:OneDriveTrashItem[]; nextOffset:number|null; partial:boolean};

function PersonalOneDriveTrash() {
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

  return <section className="trash-surface" aria-label="개인 OneDrive 휴지통">

    <p className="trash-personal-help">전체 목록 확인과 복원은 OneDrive에서 할 수 있습니다.{' '}
      <a href="https://onedrive.live.com/recycle" target="_blank" rel="noreferrer">OneDrive 휴지통 열기</a>
    </p>
    {items.length > 0 && <ul className="trash-list">{items.map(item => <li key={item.id}>
      <div className="trash-name">
        {item.folder ? <Folder size={18} aria-hidden /> : <FileText size={18} aria-hidden />}
        <div><strong>{item.name}</strong><small>OneDrive · {item.rootName}</small>
          <small>이동일 <time dateTime={item.trashedAt}>{new Date(item.trashedAt).toLocaleString('ko-KR')}</time></small>
        </div>
      </div>
    </li>)}</ul>}
    {loading ? <ContentSkeleton label="OneDrive 휴지통을 확인하는 중…" />
      : error ? <p role="alert">{error} <button type="button" onClick={()=>setRequest({offset:request.offset})}>다시 불러오기</button></p>
      : <>{partial && <p role="status">일부 항목의 OneDrive 상태를 확인하지 못했습니다.</p>}
        {!items.length && next === null && !partial && <EmptyTrash personal />}
        {next !== null && <button type="button" onClick={()=>setRequest({offset:next})}>더 불러오기</button>}</>}
  </section>;
}
