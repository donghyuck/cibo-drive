import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Pencil, Trash2, X } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';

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
  const {t:localizedUi}=useUiLocale();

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
                ? localizedUi("ui.restore-from-trash")
                : moveFrom
                  ? localizedUi("ui.move-to-folder")
                  : localizedUi("ui.manage-items-2")}
          </h2>
          <button
            className="icon"
            type="button"
            aria-label={localizedUi("ui.close")}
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
            aria-label={localizedUi("ui.manage-items")}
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
                {a === 'trash' ? localizedUi("ui.trash") : titles[a]}
              </button>
            ))}
          </div>
        )}
        {(action === 'rename' || action === 'restore') && (
          <label>
            {restore ? localizedUi("ui.name-to-restore") : localizedUi("ui.new-name")}
            <input
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {action === 'move' && (
          <label><LocalizedUiText id="ui.destination-folder"/><Dropdown
              className="form-select"
              required
              value={parent}
              onChange={(e) => setParent(e.target.value)}
            >
              <option value=""><LocalizedUiText id="ui.choose-folder"/></option>
              {folders
                .filter((f) => f.id !== moveFrom)
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path.join(' / ')} <LocalizedUiText id="ui.files-including-descendants"/> {f.file_count}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></option>
                ))}
            </Dropdown>
          </label>
        )}
        {restore && item.svn && (
          <p><LocalizedUiText id="ui.restoring-lets-you-reuse-existing-svn"/></p>
        )}
        {check && !impact && !error && (
          <p role="status"><LocalizedUiText id="ui.checking-folder-and-svn-connection"/></p>
        )}
        {check &&
          impact &&
          (impact.connections > 0 || action === 'disconnect') && (
            <section className="svn-impact">
              <strong>
                {action === 'disconnect'
                  ? localizedUi("ui.disconnect-this-folder-from-svn")
                  : impact.linked
                    ? localizedUi("ui.this-folder-is-linked-to-svn")
                    : localizedUi("ui.contains-svn-linked-subfolders")}
              </strong>
              <p><LocalizedUiText id="ui.subfolders"/> {impact.folders.toLocaleString()}<LocalizedUiText id="ui.items-files" englishLeadingSpace/>{' '}
                {impact.files.toLocaleString()}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></p>
              <p>
                {action === 'disconnect'
                  ? localizedUi("ui.folders-files-and-versions-are-retained")
                  : localizedUi("ui.move-this-folder-and-descendants-to")}
              </p>
              <p><LocalizedUiText id="ui.originals-in-the-svn-repository-are"/></p>
              {impact.busy && (
                <p role="alert"><LocalizedUiText id="ui.first-check-commits-that-are-in"/></p>
              )}
              {action === 'disconnect' && !impact.canDisconnect && (
                <p role="alert"><LocalizedUiText id="ui.check-the-connection-status-and-disconnect"/></p>
              )}
            </section>
          )}
        {action === 'trash' && (!item.folder || impact?.connections === 0) && (
          <p>
            {item.folder
              ? localizedUi("ui.move-this-folder-and-descendants-to-2")
              : localizedUi("ui.move-this-file-to-trash")}{' '}<LocalizedUiText id="ui.existing-links-cannot-open-this-item"/></p>
        )}
        {error && <p role="alert"><UiMessage text={error}/></p>}
        <footer>
          <button type="button" disabled={busy} onClick={close}><LocalizedUiText id="ui.cancel"/></button>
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
