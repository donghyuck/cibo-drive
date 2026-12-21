import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Pencil, Trash2, X } from 'lucide-react';
import { api, post } from './drive-api';

export type DriveItem = {
  id: string;
  name: string;
  ancestor_ids?: string[];
  folder: boolean;
  location?: string[];
  parent_id?: string;
  trashed_at?: string;
  svn?: { address?: string; canDisconnect?: boolean };
};
type Impact = {
  files: number;
  folders: number;
  connections: number;
  linked: boolean;
  canDisconnect: boolean;
  busy: boolean;
  token: string;
};
type Action = 'rename' | 'move' | 'trash' | 'restore' | 'disconnect';
const titles = {
  disconnect: 'SVN 연결 해제',
  rename: '이름 변경',
  move: '이동',
  trash: '휴지통으로 이동',
  restore: '복원',
};

export function EntryTools({
  item,
  initialAction,
  restore,
  moveFrom,
  close,
  changed,
}: {
  item: DriveItem;
  initialAction?: Exclude<Action, 'restore'>;
  restore: boolean;
  moveFrom: string | null;
  close: () => void;
  changed: (action: Action) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [action, setAction] = useState<Action>(
    restore ? 'restore' : (initialAction ?? (moveFrom ? 'move' : 'rename')),
  );
  const [name, setName] = useState(item.name),
    [parent, setParent] = useState('');
  const [folders, setFolders] = useState<
    { id: string; path: string[]; file_count: number }[]
  >([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  useEffect(() => {
    if (action !== 'move') return;
    let alive = true;
    api('destinations/' + item.id)
      .then((rows) => {
        if (alive) setFolders(rows);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [action, item.id]);
  const check = item.folder && (action === 'trash' || action === 'disconnect');
  const [impact, setImpact] = useState<Impact>();
  useEffect(() => {
    if (!check) return;
    const controller = new AbortController();
    setImpact(undefined);
    api('entries/' + item.id + '/impact', { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setImpact(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [check, item.id]);
  const blocked =
    check &&
    (!impact ||
      impact.busy ||
      (action === 'disconnect' && !impact.canDisconnect));
  async function submit() {
    if (busy || blocked) return;
    setBusy(true);
    setError('');
    try {
      await post(
        'entries/' + item.id + '/' + action,
        action === 'move'
          ? { parent, expectedParent: moveFrom ?? undefined }
          : action === 'trash' || action === 'disconnect'
            ? { impactToken: impact?.token }
            : { name },
      );
      changed(action);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={ref}
      className="entry-dialog"
      aria-labelledby="entry-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <header>
          <h2 id="entry-title">
            {action === 'disconnect'
              ? titles.disconnect
              : restore
                ? '휴지통에서 복원'
                : moveFrom
                  ? '폴더로 이동'
                  : '항목 관리'}
          </h2>
          <button
            className="icon"
            type="button"
            aria-label="닫기"
            disabled={busy}
            onClick={close}
          >
            <X />
          </button>
        </header>
        <p className="item-context">{item.name}</p>
        {!restore && !moveFrom && action !== 'disconnect' && (
          <div
            className="entry-actions segmented-control"
            role="group"
            aria-label="항목 관리 방식"
          >
            {(['rename', 'move', 'trash'] as const).map((a) => (
              <button
                type="button"
                disabled={busy}
                key={a}
                aria-pressed={action === a}
                onClick={() => {
                  setAction(a);
                  setError('');
                }}
              >
                {a === 'rename' ? (
                  <Pencil />
                ) : a === 'move' ? (
                  <ArrowRightLeft />
                ) : (
                  <Trash2 />
                )}
                {a === 'trash' ? '휴지통' : titles[a]}
              </button>
            ))}
          </div>
        )}
        {(action === 'rename' || action === 'restore') && (
          <label>
            {restore ? '복원할 이름' : '새 이름'}
            <input
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {action === 'move' && (
          <label>
            대상 폴더
            <select
              className="form-select"
              required
              value={parent}
              onChange={(e) => setParent(e.target.value)}
            >
              <option value="">폴더 선택</option>
              {folders
                .filter((f) => f.id !== moveFrom)
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path.join(' / ')} · 하위 포함 파일 {f.file_count}개
                  </option>
                ))}
            </select>
          </label>
        )}
        {restore && item.svn && (
          <p>
            복원하면 기존 SVN 연결 설정을 다시 사용할 수 있습니다. 동기화는
            자동으로 실행되지 않습니다.
          </p>
        )}
        {check && !impact && !error && (
          <p role="status">폴더와 SVN 연결을 확인하고 있습니다…</p>
        )}
        {check &&
          impact &&
          (impact.connections > 0 || action === 'disconnect') && (
            <section className="svn-impact">
              <strong>
                {action === 'disconnect'
                  ? '이 폴더의 SVN 연결을 해제할까요?'
                  : impact.linked
                    ? 'SVN에 연결된 폴더입니다.'
                    : '하위에 SVN 연결 폴더가 있습니다.'}
              </strong>
              <p>
                하위 폴더 {impact.folders.toLocaleString()}개 · 파일{' '}
                {impact.files.toLocaleString()}개
              </p>
              <p>
                {action === 'disconnect'
                  ? '드라이브의 폴더와 파일, 버전은 유지됩니다. 이 폴더의 연결 설정과 동기화 기준만 삭제됩니다.'
                  : `이 폴더와 하위 항목을 휴지통으로 이동합니다. 복원할 때까지 SVN 동기화가 중지되며 연결 설정은 유지됩니다.`}
              </p>
              <p>SVN 저장소의 원본은 변경되지 않습니다.</p>
              {impact.busy && (
                <p role="alert">
                  진행 중이거나 결과가 확인되지 않은 커밋을 먼저 확인하세요.
                </p>
              )}
              {action === 'disconnect' && !impact.canDisconnect && (
                <p role="alert">연결 상태와 해제 권한을 다시 확인하세요.</p>
              )}
            </section>
          )}
        {action === 'trash' && (!item.folder || impact?.connections === 0) && (
          <p>
            {item.folder
              ? '이 폴더와 하위 항목을 휴지통으로 이동합니다.'
              : '이 파일을 휴지통으로 이동합니다.'}{' '}
            복원하기 전까지 기존 링크로 열 수 없습니다.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={close}>
            취소
          </button>
          <button
            className="primary"
            disabled={
              busy || blocked || (action === 'move' ? !parent : !name.trim())
            }
          >
            {titles[action]}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
