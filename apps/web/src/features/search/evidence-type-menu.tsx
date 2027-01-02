import { Check, ChevronDown, Files, Layers } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useCatalogLabel, type CatalogTypeDefinition } from '../workspace/catalog-fields';
import { useDriveLocale } from '../../shared/i18n/drive-language';

export function EvidenceTypeMenu({definitions, selected, onSelect, onOpen}: {
  definitions: CatalogTypeDefinition[];
  selected: string;
  onSelect: (type:string)=>void;
  onOpen: ()=>void;
}) {
  const {label} = useDriveLocale();
  const catalogLabel = useCatalogLabel();
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open,setOpen] = useState(false);
  const options = [{id:'',name:label('모든 자료 유형','All document types')},
    ...definitions.filter(item=>item.active).map(item=>({id:item.id,name:catalogLabel(item.id)}))];

  useLayoutEffect(()=>{
    if (!open) return;
    const panel=menu.current!;
    const anchor=trigger.current!;
    function place() {
      const box=anchor.getBoundingClientRect();
      const below=innerHeight-box.bottom-16;
      const above=box.top-16;
      const useAbove=below<Math.min(panel.scrollHeight,320) && above>below;
      panel.style.maxHeight=Math.max(40,Math.min(320,useAbove ? above : below))+'px';
      panel.style.left=Math.max(8,Math.min(box.right-panel.offsetWidth,innerWidth-panel.offsetWidth-8))+'px';
      panel.style.top=Math.max(8,useAbove ? box.top-panel.offsetHeight-8 : box.bottom+8)+'px';
    }
    place();
    const current=panel.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    current?.focus({preventScroll:true});
    current?.scrollIntoView({block:'nearest'});
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    return ()=>{
      window.removeEventListener('resize',place);
      window.removeEventListener('scroll',place,true);
    };
  },[open,options.length]);

  function close() {
    menu.current?.hidePopover();
    setOpen(false);
    trigger.current?.focus({preventScroll:true});
  }

  return <>
    <button ref={trigger} type="button" className="evidence-filter-toggle choice-trigger" aria-expanded={open}
      aria-controls={menuId} aria-haspopup="listbox" popoverTarget={menuId}
      aria-label={selected ? label('자료 유형 · '+catalogLabel(selected),'Document type · '+catalogLabel(selected)) : label('자료 유형','Document type')}
      onKeyDown={event=>{
        if (event.key==='ArrowDown' && !open) {
          event.preventDefault();
          menu.current?.showPopover();
        }
      }}>
      <span>{selected ? catalogLabel(selected) : label('자료 유형','Document type')}</span>
      <ChevronDown size={13} aria-hidden="true" />
    </button>
    <div id={menuId} ref={menu} popover="auto" role="listbox" className="evidence-type-menu choice-menu choice-options"
      aria-label={label('검색 자료 유형','Search document type')}
      onToggle={event=>{const visible=event.newState==='open';setOpen(visible);if(visible)onOpen();}}
      onKeyDown={event=>{
        if (event.key==='Escape') {
          event.preventDefault();
          close();
          return;
        }
        if (event.key==='Tab') { close(); return; }
        const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
        const index=items.indexOf(document.activeElement as HTMLButtonElement);
        const next={ArrowDown:(index+1)%items.length,ArrowUp:(index-1+items.length)%items.length,
          Home:0,End:items.length-1}[event.key];
        if (next===undefined) return;
        event.preventDefault();
        items[next]?.focus();
      }}>
      {options.map((option,index)=>{
        const Icon=index ? Files : Layers;
        return <button key={option.id} type="button" role="option" tabIndex={-1}
          aria-selected={selected===option.id} onClick={()=>{onSelect(option.id);close();}}>
          <Icon size={16} aria-hidden="true" />
          <span>{option.name}</span>
          {selected===option.id && <Check size={16} aria-hidden="true" />}
        </button>;
      })}
    </div>
  </>;
}
