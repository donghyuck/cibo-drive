import {useDriveLocale} from './drive-language';

export type UploadFailure = {file: File; target: string; message: string};

export function UploadFeedback({failure, progress, busy, retry, dismiss}: {
  failure: UploadFailure | null; progress?: number; busy: boolean; retry: () => void; dismiss: () => void;
}) {
  const {label}=useDriveLocale();
  return <>
    {busy && <div className="preview-upload-meter">
      <span role="status">{progress === 100 ? label('서버에서 저장 중…','Saving on the server…')
        : label('업로드 진행 중', 'Uploading') + (progress === undefined ? '…' : ' · ' + progress + '%')}</span>
      <progress aria-label={label('업로드 진행률','Upload progress')} max={100} value={progress === 100 ? undefined : progress}/>
    </div>}
    {failure && <div className="upload-failure">
      <div role="alert">
        <strong>{label('업로드 실패','Upload failed')}</strong>
        <p>{label('파일','File')} · {failure.file.name}</p>
        <p>{label('대상 위치','Destination')} · {failure.target}</p>
        <p>{failure.message}</p>
      </div>
      <button type="button" disabled={busy} onClick={retry}>{label('다시 시도','Try again')}</button>
      <button type="button" disabled={busy} onClick={dismiss}>{label('닫기','Dismiss')}</button>
    </div>}
  </>;
}
