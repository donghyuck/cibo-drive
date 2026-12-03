import { useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ListTree } from 'lucide-react';

export function ReaderOutline({ label, target, children }: {
  label: string;
  target?: HTMLElement | null;
  children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const content = <div className="reader-toc">
    <button ref={trigger} type="button" className="icon" popoverTarget={id} aria-label="목차 열기" title="목차">
      <ListTree size={17} aria-hidden />
    </button>
    <nav id={id} popover="auto" className="reader-toc-panel" aria-label={label}
      onToggle={event => {
        const panel=event.currentTarget, anchor=trigger.current?.getBoundingClientRect();
        if (!anchor || event.newState !== 'open') return;
        panel.style.left=Math.max(8,Math.min(anchor.right-panel.offsetWidth,window.innerWidth-panel.offsetWidth-8))+'px';
        panel.style.top=Math.max(8,Math.min(anchor.bottom+6,window.innerHeight-panel.offsetHeight-8))+'px';
      }}
      onClick={event => {
        if (event.target instanceof Element && event.target.closest('button')) {
          event.currentTarget.hidePopover();
          trigger.current?.focus({preventScroll:true});
        }
      }}>
      <h3>목차</h3>
      {children}
    </nav>
  </div>;
  return target ? createPortal(content,target) : content;
}
