import {useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {useId,useRef,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {Search} from 'lucide-react';

export function ReaderSearchMenu({target,children,onClose}:{target:HTMLElement;children:ReactNode;onClose?:()=>void}){
  const {t:localizedUi}=useUiLocale();

  const searchId=useId();
  const searchButton=useRef<HTMLButtonElement>(null);
  return createPortal(<>
          <button type="button" ref={searchButton} className="icon" popoverTarget={searchId} aria-label={localizedUi("ui.search-document")} title={localizedUi("ui.search-document")}><Search size={17}/></button>
          <div id={searchId} className="md-find-popover" popover="auto" onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();e.currentTarget.hidePopover();searchButton.current?.focus()}}} onToggle={e=>{
            const box=e.currentTarget,anchor=searchButton.current?.getBoundingClientRect();
            if(e.newState==='open' && anchor){
              box.style.left=Math.max(8,Math.min(innerWidth-box.offsetWidth-8,anchor.left))+'px';
              box.style.top=(anchor.bottom+6)+'px';box.querySelector('input')?.focus();
            }else if(e.newState==='closed'){onClose?.()}
          }}>{children}</div>
        </>,target);
}
