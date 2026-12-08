import {ChevronLeft,ChevronRight} from 'lucide-react';
import {useEffect,useState,type RefObject} from 'react';

export function ContentEdges({first,last,turn}:{first:boolean;last:boolean;turn:(delta:number)=>void}){
  return <nav className="content-edges" aria-label="콘텐츠 페이지 이동">
    <button type="button" title="이전 페이지" aria-label="본문 이전 페이지" disabled={first} onClick={()=>turn(-1)}><ChevronLeft size={18}/></button>
    <button type="button" title="다음 페이지" aria-label="본문 다음 페이지" disabled={last} onClick={()=>turn(1)}><ChevronRight size={18}/></button>
  </nav>;
}
export function ScrollEdges({viewport}:{viewport:RefObject<HTMLDivElement|null>}){
  const [limits,setLimits]=useState({first:true,last:true});
  useEffect(()=>{
    const el=viewport.current;if(!el)return;
    function measure(){if(el)setLimits({first:el.scrollTop<=1,last:el.scrollTop+el.clientHeight>=el.scrollHeight-1})}
    const observer=new ResizeObserver(measure);observer.observe(el);if(el.firstElementChild)observer.observe(el.firstElementChild);
    measure();el.addEventListener('scroll',measure,{passive:true});
    return ()=>{observer.disconnect();el.removeEventListener('scroll',measure)};
  },[viewport]);
  if(limits.first && limits.last)return null;
  return <ContentEdges {...limits} turn={delta=>{const el=viewport.current;if(el)el.scrollBy(0,delta*el.clientHeight)}}/>;
}
