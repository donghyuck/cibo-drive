import { ArrowUpRight } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from './drive-api';
import { useDriveLocale } from './drive-language';

type Topic = {key: string; label: string; count: number};
type Relation = Topic & {shared: number; co: number};
type Relations = {center: Topic | null; related: Relation[]};
const positions = [[21,29],[79,29],[21,68],[79,68],[50,16],[50,84]];

export function KeywordRelations({folderId, revision, selected, paired, onTopic, onPair}: {
  folderId?: string;
  revision: number;
  selected: string;
  paired: string;
  onTopic: (label: string) => void;
  onPair: (label: string) => void;
}) {
  const {label} = useDriveLocale();
  const id = useId();
  const graph = useRef<HTMLDivElement>(null);
  const [result,setResult] = useState<{key:string;data?:Relations;failed?:true}>();
  const requestKey = JSON.stringify([folderId,revision,selected]);
  useEffect(()=>{
    if (!selected) return;
    const request = new AbortController();
    const params = new URLSearchParams({keyword:selected,...(folderId ? {folderId} : {})});
    void api('keywords/relations?'+params,{signal:request.signal}).then((data:Relations)=>{
      if (!request.signal.aborted) setResult({key:requestKey,data});
    }).catch(()=>{
      if (!request.signal.aborted) setResult({key:requestKey,failed:true});
    });
    return ()=>{request.abort();};
  },[requestKey,selected,folderId]);

  const current = result?.key===requestKey ? result : undefined;
  const data = current?.data;
  useEffect(()=>{
    const element=graph.current;
    if (!element || !data?.center || !data.related.length) return;
    const center=element.querySelector('.topic-map-center')!;
    const nodes=element.querySelectorAll('.topic-map-node');
    const edges=element.querySelectorAll<HTMLElement>('.topic-map-edge');
    function layout() {
      const bounds=element!.getBoundingClientRect();
      if (!bounds.width) return;
      const origin=center.getBoundingClientRect();
      const cx=origin.left+origin.width/2, cy=origin.top+origin.height/2;
      nodes.forEach((node,index)=>{
        const target=node.getBoundingClientRect(), edge=edges[index];
        const dx=target.left+target.width/2-cx, dy=target.top+target.height/2-cy;
        const length=Math.hypot(dx,dy);
        if (!length) return;
        const x=dx/length, y=dy/length;
        const gap=(box:DOMRect)=>Math.min(box.width/2/Math.abs(x),box.height/2/Math.abs(y))+7;
        const start=gap(origin), end=gap(target);
        Object.assign(edge.style,{left:(cx-bounds.left+x*start)+'px',top:(cy-bounds.top+y*start)+'px',
          width:Math.max(0,length-start-end)+'px',transform:'rotate('+Math.atan2(dy,dx)+'rad)'});
      });
    }
    const observer=new ResizeObserver(layout);
    observer.observe(element);
    observer.observe(center);
    nodes.forEach(node=>observer.observe(node));
    layout();
    return ()=>observer.disconnect();
  },[data]);

  if (!selected) return null;
  return <section className="topic-relations" aria-labelledby={id}>
    <h2 id={id}>{label('연관 키워드','Related keywords')}</h2>
    {!current ? <p role="status">{label('연관 키워드를 찾고 있습니다…','Finding related keywords…')}</p>
      : current.failed ? <p role="status">{label('연관 키워드를 불러오지 못했습니다.','Related keywords could not be loaded.')}</p>
      : !data?.center || !data.related.length ? <p>{label('이 검색 범위에 표시할 연관 키워드가 없습니다.','No related keywords in this scope.')}</p>
      : <>
        <p>{label('연관 주제를 선택해 함께 태깅된 문서를 보거나 다른 주제로 이동하세요.',
          'Select a topic to see jointly tagged documents or switch topics.')}</p>
        <div className="topic-map" ref={graph}>
          {data.related.map(item=><span key={item.key} className="topic-map-edge" aria-hidden="true"
            data-kind={item.shared ? 'shared' : 'semantic'} style={{borderTopWidth:item.shared ? 2+3*item.co : 2}}/>)}
          <span className="topic-map-center">{data.center.label}<small>{data.center.count}</small></span>
          {data.related.map((item,index)=><button type="button" key={item.key} className="topic-map-node"
            data-kind={item.shared ? 'shared' : 'semantic'} aria-pressed={item.shared ? paired===item.key : undefined}
            aria-describedby={id+'-tip-'+index} data-tip-side={positions[index][1]<20 ? 'below' : undefined}
            style={{left:positions[index][0]+'%',top:positions[index][1]+'%'}}
            onKeyDown={event=>{if (event.key==='Escape') event.currentTarget.dataset.tipDismissed='true';}}
            onPointerLeave={event=>{delete event.currentTarget.dataset.tipDismissed;}}
            onBlur={event=>{delete event.currentTarget.dataset.tipDismissed;}}
            onClick={()=>item.shared ? onPair(paired===item.key ? '' : item.label) : onTopic(item.label)}>
            {item.label}{item.shared>0 && <small>{item.shared}</small>}
            <span role="tooltip" className="topic-map-tooltip" id={id+'-tip-'+index}>
              {item.shared
                ? paired===item.key ? label('공통 문서 필터 해제','Clear jointly tagged filter')
                  : label(`함께 태깅된 문서 ${item.shared}개 보기`,`Show ${item.shared} jointly tagged documents`)
                : label('이 주제로 이동','Switch to this topic')}
            </span>
          </button>)}
        </div>
        <div className="topic-map-legend">
          <span>{label('실선 · 함께 태깅된 문서 수','Solid · jointly tagged documents')}</span>
          <span>{label('점선 · 의미가 가까운 주제','Dashed · semantically related topics')}</span>
        </div>
        <div className="topic-relation-list">
          {([true,false] as const).map(shared=>{
            const items=data.related.filter(item=>Boolean(item.shared)===shared);
            return items.length>0 && <div key={String(shared)}>
              <h3>{shared ? label('함께 태깅된 주제','Jointly tagged topics') : label('의미가 가까운 주제','Semantically related topics')}</h3>
              <ul>{items.map(item=><li key={item.key}><button type="button"
                aria-pressed={shared ? paired===item.key : undefined}
                onClick={()=>shared ? onPair(paired===item.key ? '' : item.label) : onTopic(item.label)}>
                {item.label}{shared ? <small>{label(`${item.shared}개`,`${item.shared} docs`)}</small> : <ArrowUpRight size={14} aria-hidden="true"/>}
              </button></li>)}</ul>
            </div>;
          })}
        </div>
      </>}
  </section>;
}
