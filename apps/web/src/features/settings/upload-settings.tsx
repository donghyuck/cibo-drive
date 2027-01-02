import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { useEffect, useState } from 'react';
import { api, post } from '../../shared/api/drive-api';
import {formatStorageBytes} from '../workspace/storage-usage';

export function UploadSettings({onSaved}: {onSaved?: (limitMiB:number) => void}) {
  const {t:localizedUi,label}=useUiLocale();

  const [limit, setLimit] = useState('');
  const [max, setMax] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api('upload-policy', { signal: controller.signal })
      .then((p) => {
        if (!controller.signal.aborted) {
          setLimit(String(p.limitMiB));
          setMax(p.maxMiB);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setMessage(e.message);
      });
    return () => controller.abort();
  }, []);
  return (
    <section aria-label={localizedUi("ui.upload-settings")}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const p = await post('admin/upload-policy', {
              limitMiB: Number(limit),
            });
            setLimit(String(p.limitMiB));
            onSaved?.(p.limitMiB);
            setMessage(
              label(`파일당 업로드 한도를 ${p.limitMiB} MiB로 저장했습니다.`,`Saved the upload limit at ${p.limitMiB} MiB.`),
            );
          } catch (e) {
            setMessage((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label><LocalizedUiText id="ui.file-upload-limit-mib"/>{' '}
          <input
            type="number"
            min={1}
            max={max}
            step={1}
            required
            value={limit}
            disabled={!max || busy}
            onChange={(e) => {
              setLimit(e.target.value);
              setMessage('');
            }}
          />
        </label>
        {limit&&<small>{label('사용자 화면 표시','Displayed to users')}: {formatStorageBytes(Number(limit)*1024**2,2)}</small>}
        <button disabled={!max || busy}><LocalizedUiText id="ui.save-limit"/></button>
      </form>
      {message && <p role="status"><UiMessage text={message}/></p>}
    </section>
  );
}
