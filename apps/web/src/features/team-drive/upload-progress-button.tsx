import {Check,LoaderCircle,RotateCcw,Upload} from 'lucide-react';
import {useDriveLocale} from '../../shared/i18n/drive-language';

export type UploadState='idle'|'pending'|'done'|'failed';
export function UploadProgressButton({state,disabled,title,onClick}:{
  state:UploadState;disabled?:boolean;title?:string;onClick:()=>void;
}) {
  const {label}=useDriveLocale();
  const [text,Icon]=({
    idle:[label('파일 올리기','Upload files'),Upload],
    pending:[label('올리는 중','Uploading'),LoaderCircle],
    done:[label('올리기 완료','Upload complete'),Check],
    failed:[label('다시 시도','Try again'),RotateCcw],
  } as const)[state];
  return <span className="upload-progress-control" data-state={state}>
    <button type="button" className="preview-primary toolbar-upload" aria-label={text} title={title??text}
      aria-busy={state==='pending'} disabled={disabled||state==='pending'} onClick={onClick}>
      <Icon size={16} aria-hidden="true"/><span>{text}</span>
    </button>
    <span className="upload-progress-announcement" role="status">{state==='idle'?'':text}</span>
  </span>;
}
