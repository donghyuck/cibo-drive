import { useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import { api, post } from './drive-api';

export type DriveItem = {
  id: string;
  name: string;
  folder: boolean;
  location?: string[];
  parent_id?: string;
  trashed_at?: string;
};
type Action = 'rename' | 'move' | 'trash' | 'restore';
const titles = {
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
  initialAction?: 'rename' | 'move' | 'trash';
  restore: boolean;
  moveFrom: string | null;
  close: () => void;
  changed: (action: Action) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [action, setAction] = useState<Action>(
    restore ? 'restore' : initialAction ?? (moveFrom ? 'move' : 'rename'),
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
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await post(
        'entries/' + item.id + '/' + action,
        action === 'move'
          ? { parent, expectedParent: moveFrom ?? undefined }
          : action === 'trash'
            ? {}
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
            {restore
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
        {!restore && !moveFrom && (
          <div className="entry-actions segmented-control" role="group" aria-label="항목 관리 방식">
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
            <select className="form-select"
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
        {action === 'trash' && (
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
            disabled={busy || (action === 'move' ? !parent : !name.trim())}
          >
            {titles[action]}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
