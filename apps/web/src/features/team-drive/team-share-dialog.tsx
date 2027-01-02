import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import { useEffect, useRef, useState } from 'react';
import { Copy, RefreshCw, X } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';

type Share = {
  id: string;
  createdAt: string;
  expiresAt: string;
  allowDownload: boolean;
  status: 'active' | 'revoked' | 'expired';
  creator: string;
  history: { at: string; action: 'view' | 'download'; allowed: boolean }[];
};

function localDate(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const timestamp = (value: string,language:string) => new Date(value).toLocaleString(language);

export function TeamShareDialog({
  file,
  close,
}: {
  file: { id: string; name: string };
  close: () => void;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const dialog = useRef<HTMLDialogElement>(null);
  const [date, setDate] = useState(() => localDate(7));
  const [time, setTime] = useState('23:59');
  const [download, setDownload] = useState(false);
  const [issued, setIssued] = useState<{ id: string; url: string }>();
  const [links, setLinks] = useState<Share[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const path = 'files/' + encodeURIComponent(file.id) + '/shares';
  useEffect(() => {
    const panel = dialog.current!;
    const controller = new AbortController();
    panel.showModal();
    api(path, { signal: controller.signal })
      .then(setLinks)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => {
      controller.abort();
      panel.close();
    };
  }, [path]);

  async function update(action?: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await action?.();
      const updated: Share[] = await api(path);
      setLinks(updated);
      setIssued((current) =>
        updated.some((link) => link.id === current?.id && link.status === 'active') ? current : undefined,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    const expiresAt = new Date(date + 'T' + time + ':59.999').toISOString();
    const link = await post(path, { expiresAt, allowDownload: download });
    setIssued({ id: link.id, url: new URL(link.path, location.origin).href });
  }
  async function revoke(id: string) {
    await api(path + '/' + id, { method: 'DELETE' });
    if (issued?.id === id) setIssued(undefined);
    setMessage('공유를 취소했습니다.');
  }
  return (
    <dialog
      ref={dialog}
      className="ux-dialog team-share"
      aria-label={localizedUi("ui.external-sharing")}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2><LocalizedUiText id="ui.external-sharing"/></h2>
        <button aria-label={localizedUi("ui.close-external-sharing")} disabled={busy} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <strong>{file.name}</strong>
      <p><LocalizedUiText id="ui.anyone-with-the-link-can-read"/></p>
      {download && /[.]pptx$/i.test(file.name) && (
        <p><LocalizedUiText id="ui.original-files-may-include-hidden-slides"/></p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void update(create);
        }}
      >
        <label><LocalizedUiText id="ui.expiration-date"/>{' '}
          <input
            required
            type="date"
            min={localDate(0)}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label><LocalizedUiText id="ui.expiration-time"/> <input required type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
        <SettingSwitch label={localizedUi("ui.allow-original-download")} description={localizedUi("ui.anyone-with-the-share-link-can")}
            checked={download}
            onChange={(e) => setDownload(e.target.checked)}
        />
        <button className="primary" disabled={busy}><LocalizedUiText id="ui.create-link"/></button>
      </form>
      <small><LocalizedUiText id="ui.valid-through-the-end-of-the"/></small>
      {issued && (
        <section>
          <p><LocalizedUiText id="ui.this-url-is-shown-only-now"/></p>
          <div>
            <input
              aria-label={localizedUi("ui.external-share-url")}
              readOnly
              value={issued.url}
              onFocus={(e) => e.target.select()}
            />
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(issued.url);
                  setMessage('공유 주소를 복사했습니다.');
                } catch {
                  setError('주소를 선택해 직접 복사하세요.');
                }
              }}
            >
              <Copy size={15} /><LocalizedUiText id="ui.copy"/></button>
          </div>
        </section>
      )}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {message && <span role="status"><UiMessage text={message}/></span>}
      <header>
        <h3><LocalizedUiText id="ui.share-links-and-access-history"/></h3>
        <button aria-label={localizedUi("ui.refresh-access-history")} disabled={busy} onClick={() => void update()}>
          <RefreshCw size={16} />
        </button>
      </header>
      {!links.length && !error && <p>{busy ? localizedUi("ui.loading") : localizedUi("ui.no-share-links-created")}</p>}
      {links.map((link) => (
        <section key={link.id}>
          <header>
            <strong>
              {{ active: localizedUi("ui.sharing"), expired: localizedUi("ui.expired-2"), revoked: localizedUi("ui.revoked") }[link.status]} ·{' '}
              {link.allowDownload ? localizedUi("ui.download-permitted") : localizedUi("ui.view-only")}
            </strong>
            {link.status === 'active' && (
              <button disabled={busy} onClick={() => void update(() => revoke(link.id))}><LocalizedUiText id="ui.revoke-share"/></button>
            )}
          </header>
          <p>
            {link.creator} · {timestamp(link.createdAt,language)} <LocalizedUiText id="ui.create-2"/><br />
            {timestamp(link.expiresAt,language)} <LocalizedUiText id="ui.expired"/></p>
          <details>
            <summary><LocalizedUiText id="ui.recent-access-history"/> {link.history.length}<LocalizedUiText id="ui.items" englishLeadingSpace/></summary>
            {!link.history.length && <p><LocalizedUiText id="ui.no-access-records"/></p>}
            {link.history.map((event, index) => (
              <div key={index}>
                <time dateTime={event.at}>{timestamp(event.at,language)}</time>
                <span>
                  {event.action === 'view' ? localizedUi("ui.view-2") : localizedUi("ui.download")} <LocalizedUiText id="ui.request"/>{' '}
                  {event.allowed ? localizedUi("ui.allowed") : localizedUi("ui.blocked")}
                </span>
              </div>
            ))}
          </details>
        </section>
      ))}
    </dialog>
  );
}
