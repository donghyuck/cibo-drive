import {useEffect,useState} from 'react';
import {FileText} from 'lucide-react';
import {api,filePreviewUrl} from './drive-api';
import {fileSize} from './file-table';
import {LoadingImage} from './loading-image';
import type {RecentDocument} from './recent-documents';
import {sourceUrl} from '../design-preview/locations';

type Info={name:string;location:string[];size:number|null;registered_at:string|null};

function RecentRow({item,preview,onOpen}:{item:RecentDocument;preview:boolean;onOpen?:(id:string)=>void}){
  const [info,setInfo]=useState<Info>();
  const [missing,setMissing]=useState(false);
  useEffect(()=>{
    if(preview || (item.registered_at!==undefined && item.size!==undefined))return;
    const controller=new AbortController();
    api('files/'+encodeURIComponent(item.id)+'/info',{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setInfo(value)})
      .catch(error=>{if(!controller.signal.aborted && [403,404].includes(error.status))setMissing(true)});
    return ()=>controller.abort();
  },[item.id,item.registered_at,item.size,preview]);
  const name=info?.name ?? item.name;
  const date=info?.registered_at ?? item.registered_at;
  const path=(info?.location ?? item.path).join(' / ');
  const format=name.includes('.')?name.split('.').pop()?.toUpperCase():'—';
  const body=<span className="file-table-name">
    <span className="file-table-thumb" aria-hidden="true"><FileText/>
      {!missing && !preview && item.hasThumbnail!==false && <LoadingImage alt="" loading="lazy" decoding="async"
        src={'/api/files/'+encodeURIComponent(item.id)+'/thumbnail'} onError={e=>{e.currentTarget.hidden=true}}/>}
    </span>
    <span className="file-table-label"><span className="file-table-title">{name}</span>
      <small>{missing?'접근할 수 없는 문서':path}</small>
    </span>
  </span>;
  return <tr>
    <td className="file-table-entry">{missing?body:<a href={preview?sourceUrl(item.id):filePreviewUrl(item.id)}
      target="_blank" rel="noopener" onClick={()=>onOpen?.(item.id)}>{body}</a>}</td>
    <td>{date ? <time dateTime={date}>{new Date(date).toLocaleDateString('ko-KR')}</time>:'—'}</td>
    <td>{fileSize(info?.size ?? item.size ?? null)}</td><td>{format}</td>
  </tr>;
}

export function RecentDocumentTable({items,preview=false,onOpen}:{items:RecentDocument[];preview?:boolean;onOpen?:(id:string)=>void}){
  if(!items.length)return <p>최근에 연 문서가 없습니다.</p>;
  return <div className="workspace recent-document-list" data-team-documents="true">
    <div className="file-table-scroll"><table className="file-table" aria-label="최근 문서">
      <colgroup><col/><col className="recent-date"/><col className="recent-size"/><col className="recent-format"/></colgroup>
      <thead><tr>{['이름','등록일','크기','형식'].map(title=><th key={title} scope="col">{title}</th>)}</tr></thead>
      <tbody>{items.map(item=><RecentRow key={item.id} item={item} preview={preview} onOpen={onOpen}/>)}</tbody>
    </table></div>
  </div>;
}
