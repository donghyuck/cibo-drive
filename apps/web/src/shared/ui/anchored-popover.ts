import {useId,useLayoutEffect,useRef,useState} from 'react';

export function useAnchoredPopover(align:'start'|'end'){
  const id=useId(),trigger=useRef<HTMLButtonElement>(null),panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  useLayoutEffect(()=>{
    if(!open || !panel.current || !trigger.current)return;
    const box=panel.current,anchor=trigger.current;
    const place=()=>{
      const a=anchor.getBoundingClientRect(),w=box.offsetWidth,h=box.offsetHeight;
      box.style.left=Math.max(8,Math.min(innerWidth-w-8,align==='end'?a.right-w:a.left))+'px';
      box.style.top=Math.max(8,a.bottom+h+8<=innerHeight?a.bottom+6:Math.min(innerHeight-h-8,a.top-h-6))+'px';
    };
    place();
    const observer=new ResizeObserver(place);observer.observe(box);observer.observe(anchor);
    window.addEventListener('resize',place);window.addEventListener('scroll',place,true);
    return ()=>{observer.disconnect();window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true)};
  },[open,align]);
  return {id,trigger,panel,open,setOpen,close:()=>panel.current?.hidePopover()};
}
