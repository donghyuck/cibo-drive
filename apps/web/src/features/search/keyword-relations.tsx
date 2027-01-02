import {useEffect, useId, useRef, useState} from 'react';
import {api} from '../../shared/api/drive-api';
import {useDriveLocale} from '../../shared/i18n/drive-language';

type Topic = {key:string; label:string; count:number};
type Relation = Topic & {shared:number; children?:Topic[]};
type Relations = {center:Topic|null; related:Relation[]};
type Point = {x:number;y:number};

function curve(a:Point,b:Point) {
  const mid=(a.x+b.x)/2;
  return `M ${a.x} ${a.y} C ${mid} ${a.y}, ${mid} ${b.y}, ${b.x} ${b.y}`;
}

export function KeywordRelations({folderId,revision,selected,paired,onTopic,onPair}: {
  folderId?:string;revision:number;selected:string;paired:string;
  onTopic:(label:string)=>void;onPair:(label:string)=>void;
}) {
  const {label}=useDriveLocale(),id=useId();
  const viewport=useRef<HTMLDivElement>(null);
  const key=JSON.stringify([folderId,revision,selected]);
  const [result,setResult]=useState<{key:string;data?:Relations}>();
  useEffect(()=>{
    if(!selected)return;
    const request=new AbortController();
    const params=new URLSearchParams({keyword:selected,...(folderId?{folderId}:{})});
    api('keywords/relations?'+params,{signal:request.signal}).then((data:Relations)=>{
      if(!request.signal.aborted)setResult({key,data});
    }).catch(()=>{if(!request.signal.aborted)setResult({key})});
    return ()=>request.abort();
  },[key,selected,folderId]);
  const pending=result?.key!==key;
  const data=!pending?result?.data:undefined;
  useEffect(()=>{
    const el=viewport.current;
    if(el)el.scrollLeft=(el.scrollWidth-el.clientWidth)/2;
  },[key,pending]);
  if(!selected)return null;
  const center={x:50,y:50};
  const items=data?.related??[];
  const count=pending?6:items.length;
  const rows=Math.ceil(count/2);
  const deep=pending||items.some(item=>item.children?.length);
  return <section className="topic-relations" aria-labelledby={id}>
    <h2 id={id}>{label('연관 키워드','Related keywords')}</h2>
    {!pending && !data ? <p role="status">{label('연관 키워드를 불러오지 못했습니다.','Could not load related keywords.')}</p>
      : !pending && (!data?.center || !count) ? <p>{label('이 검색 범위에 표시할 연관 키워드가 없습니다.','No related keywords in this scope.')}</p>
      : <><div ref={viewport} className="mindmap-viewport" aria-busy={pending} role="region" aria-label={label('키워드 맵','Keyword map')} tabIndex={0}>
        <div className="mindmap" data-loading={pending||undefined} data-deep={deep||undefined} style={{height:Math.max(324,rows*108)}}>
          <span className="map-pill map-root" style={{left:'50%',top:'50%'}}>{data?.center?.label}<small>{data?.center?.count}</small></span>
          {Array.from({length:count},(_,i)=>{
            const left=i%2===0,item=items[i];
            const sideRows=left?rows:Math.floor(count/2);
            const node={x:left?(deep?30:20):(deep?70:80),y:(Math.floor(i/2)+.5)*100/sideRows};
            const children=item?.children??[];
            const leaves=Array.from({length:pending && i%3===0?2:children.length},(_,j)=>({
              x:left?10:90,y:node.y+(j-((pending?2:children.length)-1)/2)*42/sideRows
            }));
            const pos=(p:Point)=>({left:p.x+'%',top:p.y+'%'});
            return <div key={item?.key??i}>
              <svg className="map-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path d={curve(center,node)} strokeDasharray={item && !item.shared?'5 4':undefined}/>
                {leaves.map((leaf,j)=><path key={j} className="map-twig" d={curve(node,leaf)}/>)}
              </svg>
              {item?<button type="button" className="map-pill" style={pos(node)} aria-pressed={item.shared?paired===item.key:undefined}
                title={item.shared ? label(`${item.label} · 함께 태깅된 문서 ${item.shared}개 보기`,`${item.label} · Show ${item.shared} jointly tagged documents`) : label(item.label+' · 이 주제로 이동',item.label+' · Switch to this topic')} onClick={()=>item.shared?onPair(paired===item.key?'':item.label):onTopic(item.label)}>
                <span>{item.label}</span><small>{item.shared||item.count}</small></button>:<span className="map-pill" style={pos(node)}/>}
              {leaves.map((leaf,j)=>children[j]?<button type="button" key={children[j].key} className="map-pill map-leaf" style={pos(leaf)}
                title={children[j].label} onClick={()=>onTopic(children[j].label)}><span>{children[j].label}</span><small>{children[j].count}</small></button>:
                <span key={j} className="map-pill map-leaf" style={pos(leaf)}/>)}
            </div>;
          })}
        </div></div>
        <p role="status">{pending?label('연관 키워드를 불러오는 중…','Loading related keywords…'):label('연결된 키워드를 선택해 관련 문서를 확인하세요.','Select a connected keyword to explore its documents.')}</p>
      </>}
  </section>;
}
