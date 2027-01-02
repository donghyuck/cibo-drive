import { UiMessage, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { createContext, useEffect, useRef, useState } from 'react';
import {IconButton} from '../../shared/ui/ui-controls';
import { X, CircleCheck, CircleAlert, TriangleAlert, Info } from 'lucide-react';

const noticeIcons = {success:CircleCheck,info:Info,warning:TriangleAlert,error:CircleAlert};
export type OperationNotice = { message: string; tone?:keyof typeof noticeIcons };
export const OperationNoticeContext = createContext<(notice: OperationNotice) => void>(()=>{});

export function OperationToast({ notice,onDismiss }: {
  notice: OperationNotice | null;
  onDismiss: () => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const tone=notice?.tone ?? 'info';
  const StatusIcon=noticeIcons[tone];
  const [hovered,setHovered] = useState(false);
  const [focused,setFocused] = useState(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!notice || tone==='error' || hovered || focused) return;
    const timer = setTimeout(onDismiss,Math.max(6000,notice.message.length*65));
    return () => clearTimeout(timer);
  },[notice,tone,hovered,focused,onDismiss]);
  function dismiss() {
    setHovered(false);
    setFocused(false);
    onDismiss();
    if (previousFocus.current?.isConnected) previousFocus.current.focus({preventScroll:true});
    previousFocus.current = null;
  }
  return (
    <div className="operation-toast" data-tone={tone} data-visible={notice ? 'true' : undefined}
      onPointerEnter={event=>{if (event.pointerType==='mouse') setHovered(true);}}
      onPointerLeave={()=>setHovered(false)}
      onFocus={event=>{
        if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) {
          previousFocus.current=event.relatedTarget;
        }
        setFocused(true);
      }}
      onBlur={()=>setFocused(false)}>
      {notice && <StatusIcon size={18} aria-hidden/>}
      <div role="status" aria-atomic="true"><UiMessage text={notice?.message}/></div>
      {notice && <IconButton label={localizedUi("ui.close-notification")} onClick={dismiss}>
        <X size={18} aria-hidden="true" />
      </IconButton>}
    </div>
  );
}
