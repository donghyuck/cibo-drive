'use client';
import {useEffect,useId} from 'react';

// Attach to the active surface, including its native dialogs and top-layer menus.
export function DriveTooltips(){
  const id=useId();
  useEffect(()=>{
    let active:HTMLElement|null=null,tip:HTMLElement|null=null,timer:number|undefined;
    function hide(){
      clearTimeout(timer);
      if(active && tip){
        const ids=(active.getAttribute('aria-describedby')||'').split(/\s+/).filter(i=>i && i!==id);
        if(ids.length)active.setAttribute('aria-describedby',ids.join(' '));else active.removeAttribute('aria-describedby');
      }
      tip?.remove();tip=null;active=null;
    }
    function target(node:EventTarget|null){
      if(!(node instanceof Element) || node.closest('.keyword-explorer'))return null;
      const el=node.closest<HTMLElement>('button,summary,a[download],a[target="_blank"],[role="option"]');
      if (!el || el.closest('details[open] > summary')) return null;
      if (el.dataset.tooltip || el.closest('.workspace-reader,.td-quick-preview,.workspace,.td-connection-popup')) return el;
      return el.matches('button[aria-label]') && !el.innerText.trim() ? el : null;
    }
    function show(el:HTMLElement|null){
      if(el===active)return;
      hide();if(!el)return;
      const text=el.dataset.tooltip || el.title || el.getAttribute('aria-label') || el.innerText.trim();
      if(!text)return;
      active=el;
      timer=window.setTimeout(()=>{
        if(!el.isConnected || !el.getClientRects().length){hide();return}
        tip=document.createElement('div');tip.id=id;tip.className='drive-action-tip';tip.role='tooltip';tip.textContent=text;
        tip.dataset.appearance=el.closest<HTMLElement>('[data-appearance]')?.dataset.appearance ?? 'day';
        (el.closest(':popover-open,dialog[open]')||document.body).appendChild(tip);
        const r=el.getBoundingClientRect(),w=tip.offsetWidth,h=tip.offsetHeight;
        tip.style.left=Math.max(6,Math.min(innerWidth-w-6,r.left+(r.width-w)/2))+'px';
        tip.style.top=(r.bottom+h+10<innerHeight?r.bottom+6:Math.max(4,r.top-h-6))+'px';
        el.setAttribute('aria-describedby',[el.getAttribute('aria-describedby'),id].filter(Boolean).join(' '));
      },400);
    }
    const enter=(e:Event)=>{if(e.type==='pointerover' && !target(e.target) && active===document.activeElement)return;show(target(e.target))};
    const leave=(e:MouseEvent|FocusEvent)=>{if(target(e.target)===active && target(e.relatedTarget)!==active && !(e.type==='pointerout' && active===document.activeElement))hide()};
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')hide()};
    document.addEventListener('pointerover',enter);document.addEventListener('pointerout',leave);
    document.addEventListener('focusin',enter);document.addEventListener('focusout',leave);
    document.addEventListener('pointerdown',hide,true);document.addEventListener('keydown',escape,true);
    window.addEventListener('resize',hide);
    return ()=>{hide();document.removeEventListener('pointerover',enter);document.removeEventListener('pointerout',leave);
      document.removeEventListener('focusin',enter);document.removeEventListener('focusout',leave);
      document.removeEventListener('pointerdown',hide,true);document.removeEventListener('keydown',escape,true);
      window.removeEventListener('resize',hide);};
  },[id]);
  return null;
}
