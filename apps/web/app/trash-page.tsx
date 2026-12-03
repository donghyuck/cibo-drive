import { ContentSkeleton } from './content-skeleton';
import { ArrowLeft, FileText, Folder, RotateCcw, Trash2 } from 'lucide-react';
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
  const [items,setItems] = useState<DriveItem[]>([]);
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [target,setTarget] = useState<{id?:string;name:string} | null>(null);
  const [purged,setPurged] = useState(0);
  const [reload,setReload] = useState(0);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setLoading(true);
    void api('trash',{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setItems(result);})
      .catch((error:Error)=>{if (!controller.signal.aborted) setError(error.message);})
      .finally(()=>{if (!controller.signal.aborted) setLoading(false);});
    return () => controller.abort();
  },[refreshKey,purged,reload]);

  return <section className="trash-page" aria-labelledby="drive-trash-heading">
    <WorkspaceHero scene="trash" className="trash-heading">
      <div>
        <p>드라이브 / 휴지통</p>
        <h1 id="drive-trash-heading" ref={heading} tabIndex={-1}>휴지통</h1>
        <p>팀 문서 공간 전체의 삭제된 파일과 폴더를 확인합니다.</p>
      </div>
      <div className="trash-actions">
        <button type="button" onClick={onBack}><ArrowLeft size={17} aria-hidden />드라이브로 돌아가기</button>
        {canPurge && !target && !loading && !error && items.length>0 &&
          <button type="button" onClick={()=>setTarget({name:'이 공간의 휴지통 전체'})}><Trash2 size={17} aria-hidden />휴지통 비우기</button>}
      </div>
    </WorkspaceHero>
    <div className="trash-content">
    {target && canPurge ? <div className="trash-surface">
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
      <p className="trash-surface">휴지통이 비어 있습니다.</p> :
      <ul className="trash-surface trash-list">
        {items.map(item=><li key={item.id}>
          <div className="trash-name">
            {item.folder ? <Folder size={19} aria-hidden /> : <FileText size={19} aria-hidden />}
            <div><strong>{item.name}</strong>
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
