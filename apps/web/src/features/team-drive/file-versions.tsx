import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { LoadingStatus } from '../workspace/loading-status';
import { useEffect, useState } from 'react';
import { History as HistoryIcon, RotateCcw } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';

type Version = {
  revision: number;
  size: number | null;
  sha256: string | null;
  authorEmail: string | null;
  at: string | null;
  current: boolean;
};
type History = { currentRevision: number; versions: Version[] };

function VersionChecksum({
  version,
  fileId,
}: {
  version: Version;
  fileId: string;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const [result, setResult] = useState('');
  const [checking, setChecking] = useState(false);
  async function compare(load: () => Promise<ArrayBuffer>, label: string) {
    setChecking(true);
    setResult('');
    try {
      const bytes = await load();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      setResult(
        `${label} · ${bytes.byteLength.toLocaleString()}바이트 · ${hash === version.sha256 ? 'SHA-256 일치' : 'SHA-256 불일치'} · ${hash}`,
      );
    } catch (e) {
      setResult((e as Error).message);
    } finally {
      setChecking(false);
    }
  }
  return (
    <details className="version-integrity">
      <summary><LocalizedUiText id="ui.verify-integrity"/></summary>
      <div>
        <small><LocalizedUiText id="ui.recorded-sha-256"/></small>
        <code>{version.sha256}</code>
        {version.current && (
          <button
            disabled={checking}
            onClick={() =>
              void compare(async () => {
                const response = await fetch(
                  '/api/files/' + encodeURIComponent(fileId),
                  { cache: 'no-store' },
                );
                if (!response.ok)
                  throw new Error(
                    '원본을 내려받을 수 없습니다. 접근 권한을 확인하세요.',
                  );
                return response.arrayBuffer();
              }, '웹 다운로드 원본')
            }
          ><LocalizedUiText id="ui.download-and-compare-web-original"/></button>
        )}
        <label><LocalizedUiText id="ui.compare-with-local-file"/>{' '}
          <input
            type="file"
            disabled={checking}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size !== version.size && version.size !== null) {
                setResult(
                  `${file.name} · 크기 불일치 (${file.size.toLocaleString()}바이트)`,
                );
                return;
              }
              if (file.size > 64 * 1024 * 1024) {
                setResult('비교할 파일은 최대 64 MiB까지 지원합니다.');
                return;
              }
              void compare(() => file.arrayBuffer(), file.name);
            }}
          />
        </label>
        <p role="status">{checking ? localizedUi("ui.calculating-checksum") : result}</p>
      </div>
    </details>
  );
}

export function FileVersions({
  fileId,
  writable,
  onRestored,
}: {
  fileId: string;
  writable: boolean;
  onRestored: (revision: number) => void;
}) {
  const {t:localizedUi,language}=useUiLocale();

  const path = 'files/' + encodeURIComponent(fileId) + '/versions';
  const [history, setHistory] = useState<History | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    setHistory(null);
    api(path, { signal: c.signal })
      .then((data) => {
        if (!c.signal.aborted) setHistory(data);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [path, refresh]);
  async function restore() {
    if (!history || selected === null || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await post(path + '/restore', {
        sourceRevision: selected,
        expectedRevision: history.currentRevision,
      });
      onRestored(result.revision);
    } catch (e) {
      setSelected(null);
      setError((e as Error).message);
      setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="version-panel" aria-label={localizedUi("ui.file-version-history")}>
      <div className="version-title">
        <HistoryIcon aria-hidden="true" size={21} />
        <h3><LocalizedUiText id="ui.version-history"/></h3>
      </div>
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {!history && !error && <LoadingStatus><LocalizedUiText id="ui.loading-versions"/></LoadingStatus>}
      {!history && error && (
        <button
          onClick={() => {
            setError('');
            setRefresh((n) => n + 1);
          }}
        ><LocalizedUiText id="ui.reload"/></button>
      )}
      {history && (
        <ol className="version-list">
          {history.versions.map((v, i) => (
            <li key={v.revision}>
              {i === 1 && (
                <h4><LocalizedUiText id="ui.archived-versions"/> <span>{history.versions.length - 1}</span>
                </h4>
              )}
              <div
                className={
                  v.current ? 'version-card version-current' : 'version-card'
                }
              >
                <div className="version-card-top">
                  <strong>v{v.revision}</strong>
                  {v.current && (
                    <span className="version-label"><LocalizedUiText id="ui.current-version-2"/></span>
                  )}
                  {writable && !v.current && selected !== v.revision && (
                    <button
                      disabled={busy}
                      onClick={() => setSelected(v.revision)}
                      aria-label={localizedUi("ui.restore-v-0", v.revision)}
                    >
                      <RotateCcw size={15} aria-hidden="true" /><LocalizedUiText id="ui.restore"/></button>
                  )}
                </div>
                <dl className="version-meta">
                  <div>
                    <dt><LocalizedUiText id="ui.added-at"/></dt>
                    <dd>
                      {v.at ? (
                        <time dateTime={v.at}>
                          {new Date(v.at).toLocaleString(language)}
                        </time>
                      ) : (
                        localizedUi("ui.not-recorded")
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt><LocalizedUiText id="ui.author"/></dt>
                    <dd>{v.authorEmail ?? localizedUi("ui.not-recorded")}</dd>
                  </div>
                  <div>
                    <dt><LocalizedUiText id="ui.size"/></dt>
                    <dd>
                      {v.size === null
                        ? localizedUi("ui.not-recorded")
                        : v.size.toLocaleString() + localizedUi("ui.bytes-2")}
                    </dd>
                  </div>
                </dl>
                {v.sha256 && <VersionChecksum fileId={fileId} version={v} />}
                {selected === v.revision && writable && (
                  <div className="version-confirm">
                    <p>
                      <strong>v{v.revision}</strong><LocalizedUiText id="ui.contents-as-new-latest-version"/>{' '}
                      <strong>v{history.currentRevision + 1}</strong><LocalizedUiText id="ui.text-3"/></p>
                    <button disabled={busy} onClick={() => setSelected(null)}><LocalizedUiText id="ui.cancel"/></button>{' '}
                    <button
                      disabled={busy}
                      className="primary"
                      onClick={() => void restore()}
                    >
                      {busy ? localizedUi("ui.restoring") : localizedUi("ui.confirm-restore")}
                    </button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {history?.versions.length === 1 && (
        <p><LocalizedUiText id="ui.no-previous-versions-archived-yet"/></p>
      )}
    </section>
  );
}
