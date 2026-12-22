import { UiMessage, useDriveLocale as useUiLocale } from './drive-language';
import { createContext, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

export type OperationNotice = { message: string };
export const OperationNoticeContext = createContext<(notice: OperationNotice) => void>(()=>{});

export function OperationToast({ notice,onDismiss }: {
  notice: OperationNotice | null;
  onDismiss: () => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const [hovered,setHovered] = useState(false);
  const [focused,setFocused] = useState(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!notice || hovered || focused) return;
    const timer = setTimeout(onDismiss,Math.max(6000,notice.message.length*65));
    return () => clearTimeout(timer);
  },[notice,hovered,focused,onDismiss]);
  function dismiss() {
    setHovered(false);
    setFocused(false);
    onDismiss();
    if (previousFocus.current?.isConnected) previousFocus.current.focus({preventScroll:true});
    previousFocus.current = null;
  }
  return (
    <div className="operation-toast" data-visible={notice ? 'true' : undefined}
      onPointerEnter={event=>{if (event.pointerType==='mouse') setHovered(true);}}
      onPointerLeave={()=>setHovered(false)}
      onFocus={event=>{
        if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) {
          previousFocus.current=event.relatedTarget;
        }
        setFocused(true);
      }}
      onBlur={()=>setFocused(false)}>
      <div role="status" aria-atomic="true"><UiMessage text={notice?.message}/></div>
      {notice && <button type="button" className="icon" aria-label={localizedUi("ui.close-notification")} title={localizedUi("ui.close-notification")} onClick={dismiss}>
        <X size={18} aria-hidden="true" />
      </button>}
    </div>
  );
}
