import { useEffect, useState } from 'react';
import { api } from './drive-api';
import { useDriveLocale } from './drive-language';
import { ContentSkeleton } from './content-skeleton';

type KeywordCount = {key: string; label: string; count: number};

export function KeywordExplorer({folderId, revision, selected, onSelect}: {
  folderId?: string;
  revision: number;
  selected: string;
  onSelect: (keyword: KeywordCount) => void;
}) {
  const {label,language} = useDriveLocale();
  const scope = folderId ?? '';
  const requestKey = scope+':'+revision;
  const [result,setResult] = useState<{key: string; items: KeywordCount[]; error?: string}>();
  useEffect(()=>{
    const request = new AbortController();
    const query = folderId ? '?'+new URLSearchParams({folderId}) : '';
    void api('keywords'+query,{signal:request.signal}).then((items: KeywordCount[])=>{
      if (!request.signal.aborted) setResult({key:requestKey,items});
    }).catch((error: Error)=>{
      if (!request.signal.aborted) setResult({key:requestKey,items:[],error:error.message});
    });
    return ()=>request.abort();
  },[folderId,requestKey]);

  const items = result?.key===requestKey ? result.items : undefined;
  const max = items?.[0]?.count ?? 1;
  const format = new Intl.NumberFormat(language);
  return <section className="keyword-explorer" aria-labelledby="keyword-explorer-title">
    <header><h2 id="keyword-explorer-title">{label('키워드 검색','Keyword search')}</h2>
      <p>{label('파일에 많이 쓰인 키워드가 크게 표시됩니다. 키워드를 누르면 관련 파일을 볼 수 있습니다.',
        'Keywords used by more files appear larger. Select a keyword to see matching files.')}</p></header>
    {!items ? <ContentSkeleton layout="keywords" label={label('키워드를 불러오는 중…','Loading keywords…')} />
      : result?.error ? <p role="alert">{result.error}</p>
      : !items.length ? <p>{label('이 범위에 표시할 키워드가 없습니다.','No keywords in this search scope.')}</p>
      : <ul className="keyword-cloud" aria-label={label('파일 수 기준 키워드','Keywords by file count')}>
        {items.map(item=>{
          const weight = max===1 ? 0 : Math.round(3*(item.count-1)/(max-1));
          return <li key={item.key}><button type="button" className="keyword-chip"
            data-weight={weight} aria-pressed={selected===item.key} onClick={()=>onSelect(item)}>
            <span>{item.label}</span>
            <small aria-label={language==='ko' ? `파일 ${item.count}개` : `${item.count} files`}>{format.format(item.count)}</small>
          </button></li>;
        })}
      </ul>}
  </section>;
}
