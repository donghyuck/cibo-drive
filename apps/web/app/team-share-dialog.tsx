import { SettingSwitch } from './setting-switch';
import { useEffect, useRef, useState } from 'react';
import { Copy, RefreshCw, X } from 'lucide-react';
import { api, post } from './drive-api';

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
const timestamp = (value: string) => new Date(value).toLocaleString('ko-KR');

export function TeamShareDialog({
  file,
  close,
}: {
  file: { id: string; name: string };
  close: () => void;
}) {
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
      aria-label="외부 공유"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2>외부 공유</h2>
        <button aria-label="외부 공유 닫기" disabled={busy} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <strong>{file.name}</strong>
      <p>
        링크를 가진 누구나 로그인 없이 추출된 본문을 읽을 수 있습니다. 파일을 교체하거나 휴지통에
        넣으면 공유가 종료됩니다.
      </p>
      {download && /[.]pptx$/i.test(file.name) && (
        <p>원본에는 숨긴 슬라이드와 발표자 노트도 포함될 수 있습니다.</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void update(create);
        }}
      >
        <label>
          만료일{' '}
          <input
            required
            type="date"
            min={localDate(0)}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label>
          만료 시각 <input required type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
        <SettingSwitch label="원본 다운로드 허용" description="공유 링크를 가진 사람이 원본 파일을 내려받을 수 있습니다."
            checked={download}
            onChange={(e) => setDownload(e.target.checked)}
        />
        <button className="primary" disabled={busy}>
          링크 만들기
        </button>
      </form>
      <small>기기 현지 시간 기준으로 선택한 분이 끝날 때까지 유효합니다.</small>
      {issued && (
        <section>
          <p>이 주소는 지금만 표시됩니다. 창을 닫거나 새 링크를 만들기 전에 복사하세요.</p>
          <div>
            <input
              aria-label="외부 공유 주소"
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
              <Copy size={15} />
              복사
            </button>
          </div>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <span role="status">{message}</span>}
      <header>
        <h3>공유 링크 및 접근 이력</h3>
        <button aria-label="접근 이력 새로고침" disabled={busy} onClick={() => void update()}>
          <RefreshCw size={16} />
        </button>
      </header>
      {!links.length && !error && <p>{busy ? '불러오는 중…' : '생성한 링크가 없습니다.'}</p>}
      {links.map((link) => (
        <section key={link.id}>
          <header>
            <strong>
              {{ active: '공유 중', expired: '만료됨', revoked: '취소됨' }[link.status]} ·{' '}
              {link.allowDownload ? '다운로드 허용' : '열람 전용'}
            </strong>
            {link.status === 'active' && (
              <button disabled={busy} onClick={() => void update(() => revoke(link.id))}>
                공유 취소
              </button>
            )}
          </header>
          <p>
            {link.creator} · {timestamp(link.createdAt)} 생성
            <br />
            {timestamp(link.expiresAt)} 만료
          </p>
          <details>
            <summary>접근 이력 · 최근 {link.history.length}건</summary>
            {!link.history.length && <p>접근 기록이 없습니다.</p>}
            {link.history.map((event, index) => (
              <div key={index}>
                <time dateTime={event.at}>{timestamp(event.at)}</time>
                <span>
                  {event.action === 'view' ? '열람' : '다운로드'} 요청 ·{' '}
                  {event.allowed ? '허용' : '차단'}
                </span>
              </div>
            ))}
          </details>
        </section>
      ))}
    </dialog>
  );
}
