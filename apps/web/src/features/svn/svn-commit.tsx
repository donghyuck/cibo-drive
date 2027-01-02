import {SvnFileUpdate} from './svn-file-update';
import {Dropdown} from '../../shared/ui/ui-controls';
import { useDriveLocale as useUiLocale, UiText as LocalizedUiText, useDriveLocale } from '../../shared/i18n/drive-language';
import { SyncMeter } from './svn-progress';
import { useSyncTask } from './svn-sync-task';
import {
  useState,
  useRef,
  useEffect,
  useMemo,
  createContext,
  useContext,
  type ReactNode,
} from 'react';
import {
  Download,
  ChevronRight,
  Cloud,
  ArrowDown,
  ArrowUp,
  ArrowDownUp,
  TriangleAlert,
  CheckCircle2,
  RefreshCw,
  GitBranch,
  Trash2,
  Plus,
  X,
} from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import { DriveFolderIcon } from '../workspace/drive-folder-icon';
import { DocumentIcon } from '../reader/document-art';
import {
  directRemote,
  pullRange,
  directions,
  itemCounts,
  pickIncoming,
  primary,
  split,
  type Change,
  type Status,
  type Tab,
} from './svn-review-model';

type Account = {
  id: string;
  username: string;
  owner: boolean;
  enabled: boolean;
};
type AccountInfo = {
  accounts: Account[];
  history: { id: string; status: string; message: string; revision?: string }[];
};
type Scope = {
  accountId: string;
  id: string;
  name: string;
  repository: string;
  prefix: string;
};
type Review = {
  id: string;
  message: string;
  changes: Change[];
  revision: number;
  account: string;
};
const icons = { receive: ArrowDown, send: ArrowUp, check: TriangleAlert };
const scopeContext = createContext<ReturnType<typeof useReview> | null>(null);

function useReview(scope: Scope, revision: number, updated: () => void) {
  const { label } = useDriveLocale();
  const [info, setInfo] = useState<AccountInfo>();
  const [account, setAccount] = useState('');
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState(''),
    [notice, notify] = useState('');
  const [loading, load] = useState(true),
    [busyAction, wait] = useState(false);
  const [refresh, reload] = useState(0);
  const sync = useSyncTask(scope.accountId, scope.id);
  const progress = sync.active?.progress;
  const busy = busyAction || !!progress;
  const [range, setRange] = useState<string | null>(null);
  const [browser, browse] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [hidden, setHidden] = useState(false),
    [children, setChildren] = useState(true);
  const [selected, choose] = useState(new Set<string>()),
    [groups, queue] = useState(new Set<string>());
  const [message, describe] = useState(''),
    [review, confirm] = useState<Review>();
  const [fileIds, setFileIds] = useState<string[]>();
  const [deleteOK, allowDelete] = useState(false);
  const base = 'svn-commit/' + scope.id;
  const lists = useMemo(() => split(status), [status]);
  const badges = useMemo(
    () => itemCounts(lists, scope.prefix),
    [lists, scope.prefix],
  );
  const retry = () => reload((n) => n + 1);
  const manual = useRef('');
  const inFlight = useRef(false);
  const clearApproval = () => {
    confirm(undefined);
    queue(new Set());
    allowDelete(false);
  };
  const latestUpdate = useRef(updated);
  latestUpdate.current = updated;
  useEffect(() => {
    if (!sync.result) return;
    notify(sync.result.notice);
    setRange(null);
    browse(null);
    setTab(null);
    setHidden(false);
    setChildren(true);
    clearApproval();
    sync.dismiss();
    latestUpdate.current();
    retry();
  }, [sync.result]);
  useEffect(() => {
    if (progress) return;
    const controller = new AbortController(),
      signal = controller.signal;
    load(true);
    setError('');
    setStatus(undefined);
    clearApproval();
    choose(new Set());
    async function check() {
      const data: AccountInfo = await api(base, { signal });
      if (signal.aborted) return;
      setInfo(data);
      const connection =
        data.accounts.find((a) => a.id === manual.current) ??
        data.accounts.find((a) => a.owner) ??
        data.accounts.find((a) => a.enabled) ??
        data.accounts[0];
      if (!connection)
        throw Error(
          label(
            '플러그인에서 같은 SVN 저장소에 본인 계정을 연결하세요.',
            'Connect your own account to this SVN repository.',
          ),
        );
      setAccount(connection.id);
      const plan: Status = await api(
        base +
          '/status?' +
          new URLSearchParams({
            connectionId: connection.id,
            hidden: hidden ? '1' : '0',
            children: children ? '1' : '0',
          }),
        { signal },
      );
      if (signal.aborted) return;
      setStatus(plan);
      choose(
        new Set(
          plan.receive
            .filter((c) => !c.reason && c.action !== 'delete')
            .map((c) => c.choice!),
        ),
      );
    }
    check()
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!signal.aborted) load(false);
      });
    return () => controller.abort();
  }, [base, refresh, revision, hidden, children, !!progress]);
  function reviewRange(path: string) {
    if (busy || inFlight.current || !status?.canPull || !children) return;
    browse(null);
    notify('');
    allowDelete(false);
    setRange(path);
    setTab('receive');
  }
  function openFiles(files: Change[]) {
    if (!files.length || busy || loading) return;
    open('send');
    setFileIds(files.map((c) => c.id!));
    describe(
      (files.length === 1
        ? (files[0].path.split('/').pop() || '파일') +
          ' ' +
          (files[0].action === 'add' ? '추가' : '수정')
        : '팀 드라이브 파일 ' + files.length + '개 반영'
      ).slice(0, 1000),
    );
  }
  function open(which?: Tab) {
    setFileIds(undefined);
    if (progress) {
      setTab('receive');
      return;
    }
    setRange(null);
    browse(null);
    notify('');
    setTab(which ?? primary(lists));
  }
  function close() {
    if (progress) {
      setTab(null);
      return;
    }
    if (inFlight.current) return;
    setRange(null);
    browse(null);
    setTab(null);
    setFileIds(undefined);
    clearApproval();
    describe('');
    setHidden(false);
    setChildren(true);
    choose(
      new Set(
        lists.receive
          .filter((c) => c.action !== 'delete')
          .map((c) => c.choice!),
      ),
    );
  }
  async function run(work: () => Promise<void>) {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    wait(true);
    notify('');
    try {
      await work();
    } catch (e) {
      notify((e as Error).message);
      retry();
    } finally {
      wait(false);
      inFlight.current = false;
    }
  }
  function receive() {
    if (busy || inFlight.current || !status?.canPull) return;
    const rows =
      range !== null
        ? pullRange(status.receive, range).ready
        : lists.receive.filter((c) => selected.has(c.choice!));
    const deletes = rows.some((c) => c.action === 'delete');
    notify('');
    sync.start({
      folderId: scope.id,
      range,
      rows,
      includeHidden: hidden,
      includeSubfolders: children,
      deleteConfirmed: deletes && (range !== null || deleteOK),
      label,
    });
  }
  async function previewCommit() {
    const plan: Review = await post(base + '/preview', {
      connectionId: account,
      itemIds: fileIds,
      message,
    });
    confirm(plan);
    queue(
      new Set(
        fileIds
          ? plan.changes
              .filter((c) => !c.reason && fileIds.includes(c.id!))
              .map((c) => c.group!)
          : [],
      ),
    );
    allowDelete(false);
  }
  async function decision(id: string, action: 'approve' | 'reject' | 'verify') {
    const result = await post(base + '/' + id + '/' + action, {
      confirmed: action === 'approve',
      groups: [...groups],
      deleteConfirmed: deleteOK,
    });
    clearApproval();
    describe('');
    notify(
      action === 'reject'
        ? label('검토를 취소했습니다.', 'Review cancelled.')
        : result.status === 'done'
          ? 'r' +
            result.revision +
            ' · ' +
            result.applied +
            label('건 커밋, ', ' committed, ') +
            result.skipped +
            label('건 보류', ' held')
          : label(
              '커밋 결과를 확인 중입니다. 다시 커밋하지 말고 이력에서 결과를 확인하세요.',
              'Check history before retrying.',
            ),
    );
    retry();
    if (result?.status === 'done') updated();
  }
  const names = {
    receive: label('가져오기', 'Pull'),
    send: label('커밋', 'Commit'),
    check: label('확인 필요', 'Review needed'),
  };
  const chooseAccount = (v: string) => {
    manual.current = v;
    describe('');
    retry();
  };
  const currentTab = tab ?? primary(lists);
  const switchTab = (t: Tab) => {
    setTab(t);
    allowDelete(false);
    notify('');
  };
  return {
    scope,
    status,
    info,
    account,
    chooseAccount,
    lists,
    names,
    badges,
    busy,
    loading,
    error,
    notice,
    retry,
    tab: currentTab,
    opened: !!tab,
    range: sync.active ? sync.active.range : range,
    progressRows: sync.active?.rows,
    reviewRange,
    browser,
    browse,
    open,
    openFiles,
    updateFile(change:Change){
      if(!change.id||busy||loading||inFlight.current||!status?.canPull)return;
      notify('');
      sync.start({folderId:scope.id,overwriteId:change.id,range:null,rows:[change],
        includeHidden:false,includeSubfolders:children,deleteConfirmed:false,label});
    },
    fileIds,
    close,
    switchTab,
    selected,
    choose,
    groups,
    queue,
    deleteOK,
    allowDelete,
    review,
    message,
    describe,
    run,
    decision,
    previewCommit,
    receive,
    hidden,
    setHidden,
    children,
    setChildren,
    progress,
  };
}
type Model = ReturnType<typeof useReview>;

export function SvnScope({
  scope,
  revision,
  updated,
  children,
}: {
  scope?: Scope;
  revision: number;
  updated: () => void;
  children: ReactNode;
}) {
  if (!scope) return <>{children}</>;
  return (
    <Connected
      key={scope.id}
      scope={scope}
      revision={revision}
      updated={updated}
    >
      {children}
    </Connected>
  );
}
function Connected({
  scope,
  revision,
  updated,
  children,
}: {
  scope: Scope;
  revision: number;
  updated: () => void;
  children: ReactNode;
}) {
  const model = useReview(scope, revision, updated);
  return (
    <scopeContext.Provider value={model}>
      {children}
      {model.opened && <ReviewDialog m={model} />}
      {model.browser && <RemoteBrowser m={model} path={model.browser} />}
    </scopeContext.Provider>
  );
}

export function SvnMark({ name, folder }: { name: string; folder: boolean }) {
  const m = useContext(scopeContext);
  const counts = m?.badges.get(name);
  if (!counts || !m) return null;
  const title = directions
    .filter((d) => counts[d])
    .map((d) => m.names[d] + ' ' + counts[d])
    .join(' · ');
  return (
    <span className="svn-marks" aria-hidden="true" title={title}>
      {directions
        .filter((d) => counts[d] > 0)
        .map((d) => {
          const deleted =
            d !== 'check' && counts.deleted === counts.receive + counts.send;
          const Icon = deleted ? Trash2 : icons[d];
          return (
            <span
              key={d}
              className="svn-mark"
              data-tone={deleted ? 'delete' : d}
            >
              <Icon size={14} />
              {folder ? counts[d] : counts.added ? <Plus size={10} /> : null}
            </span>
          );
        })}
    </span>
  );
}

export function SvnFileCommit({
  items,
  row = false,
}: {
  items: { id: string; name: string; folder: boolean }[];
  row?: boolean;
}) {
  const {t:localizedUi}=useUiLocale();

  const m = useContext(scopeContext);
  if (!m?.status || m.loading || m.busy) return null;
  const single=items.length===1&&!items[0].folder ? items[0] : undefined;
  const update=single&&m.status.canPull&&m.status.fileUpdates?.find(c=>c.id===single.id);
  if(single&&update)return <SvnFileUpdate name={single.name} path={update.path} row={row}
    snapshot={update.choice} conflict={update.conflict} onApprove={()=>m.updateFile(update)}/>;
  if (!m.status.canPush) return null;
  const ids = new Set(items.filter((i) => !i.folder).map((i) => i.id));
  const files = m.lists.send.filter(
    (c) =>
      c.id &&
      ids.has(c.id) &&
      !c.folder &&
      c.id === c.group &&
      (c.action === 'add' || c.action === 'modify'),
  );
  if (!files.length) return null;
  return (
    <>
      {!row && items.length > files.length && (
        <small><LocalizedUiText id="ui.exclude-from-commit"/> {items.length - files.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></small>
      )}
      <button
        type="button"
        className={row ? 'team-svn-commit' : 'svn-primary'}
        aria-label={row ? items[0].name + localizedUi("ui.svn-commit-2") : undefined}
        disabled={files.length > 100}
        title={
          files.length > 100
            ? localizedUi("ui.select-up-to-100-items")
            : localizedUi("ui.review-commit-for-selected-files")
        }
        onClick={(e) => {
          e.stopPropagation();
          m.openFiles(files);
        }}
      >
        <ArrowUp size={14} />
        {row ? localizedUi("ui.commit") : localizedUi("ui.svn-commit-3") + files.length + localizedUi("ui.items-2")}
      </button>
    </>
  );
}

export function SvnBar({ compact = false }: { compact?: boolean }) {
  const m = useContext(scopeContext);
  const { label, language } = useDriveLocale();
  if (!m) return null;
  const { scope, status, names, lists, loading, error, open, busy } = m;
  if (m.progress)
    return (
      <section
        className={'svn-bar syncing' + (compact ? ' compact' : '')}
        aria-label={label('SVN 변경 상태', 'SVN change status')}
      >
        <div className="svn-origin">
          <GitBranch size={16} />
          <strong>SVN</strong>
          <span>{scope.repository}</span>
        </div>
        <SyncMeter progress={m.progress} compact />
        <button className="svn-primary" onClick={() => open()}>
          {label('진행 상황 보기', 'View progress')}
        </button>
      </section>
    );
  const count = lists.receive.length + lists.send.length + lists.check.length;
  const mixed = !!(lists.receive.length && lists.send.length);
  const main = primary(lists);
  const action = mixed
    ? label('변경 검토', 'Review changes')
    : main === 'check'
      ? label('보류 항목 검토', 'Review holds')
      : main === 'receive'
        ? label('가져오기 검토', 'Review pull')
        : label('커밋 검토', 'Review commit');
  return (
    <section
      className={compact ? 'svn-bar compact' : 'svn-bar'}
      aria-label={label('SVN 변경 상태', 'SVN change status')}
    >
      <div className="svn-origin">
        <GitBranch size={16} />
        <strong>SVN</strong>
        <span title={scope.name}>
          {scope.repository}
          {scope.prefix ? ' / ' + scope.name : ''}
        </span>
        {status?.revision != null && <code>r{status.revision}</code>}
      </div>
      <div className="svn-totals" aria-live="polite">
        {loading ? (
          <span className="svn-loading">
            {label('변경 확인 중…', 'Checking changes…')}
          </span>
        ) : error ? (
          <span data-tone="check" title={error}>
            {label('연결 확인 필요', 'Check connection')}
          </span>
        ) : !count ? (
          <span>
            <CheckCircle2 size={16} />
            {label('최신 상태', 'Up to date')}
          </span>
        ) : (
          directions.map((d) => {
            const Icon = icons[d];
            return (
              <button
                key={d}
                data-tone={d}
                disabled={busy}
                data-empty={!lists[d].length}
                onClick={() => open(d)}
              >
                <Icon size={15} />
                {d === 'receive'
                  ? label('받을 변경', 'Incoming')
                  : d === 'send'
                    ? label('보낼 변경', 'Outgoing')
                    : names.check}
                <b>{lists[d].length}</b>
              </button>
            );
          })
        )}
      </div>
      <div className="svn-controls">
        {status && (
          <time dateTime={status.checkedAt}>
            {new Date(status.checkedAt).toLocaleTimeString(
              language === 'ko' ? 'ko-KR' : 'en-US',
              { hour: '2-digit', minute: '2-digit' },
            )}{' '}
            {label('확인', 'checked')}
          </time>
        )}
        <button
          className="svn-refresh"
          aria-label={label('SVN 상태 새로고침', 'Refresh SVN status')}
          title={label('SVN 상태 새로고침', 'Refresh SVN status')}
          disabled={loading || busy}
          onClick={m.retry}
        >
          <RefreshCw size={15} />
        </button>
        {!compact &&
          status?.canPull &&
          m.children &&
          pullRange(status.receive, '').ready.length > 0 && (
            <button
              disabled={busy}
              className="svn-full"
              onClick={() => m.reviewRange('')}
            >
              {label('전체 동기화', 'Sync all')}
            </button>
          )}
        {!loading && (
          <button
            className="svn-primary"
            data-tone={main}
            onClick={() => open()}
          >
            {busy
              ? label('처리 중…', 'Working…')
              : error
                ? label('연결 확인', 'Check connection')
                : count
                  ? action
                  : label('변경 검토', 'Review changes')}
          </button>
        )}
      </div>
      {status && !status.canPush && (
        <small><LocalizedUiText id="ui.commit-unavailable-check-commit-permission-and"/></small>
      )}
      {m.notice && !m.opened && <small aria-live="polite">{m.notice}</small>}
    </section>
  );
}
export function SvnDetailsStatus({
  scope,
  updated,
}: {
  scope: Scope;
  updated: () => void;
}) {
  const m = useContext(scopeContext);
  if (m?.scope.id === scope.id) return <SvnBar compact />;
  return (
    <SvnScope scope={scope} revision={0} updated={updated}>
      <SvnBar compact />
    </SvnScope>
  );
}

function ReviewDialog({ m }: { m: Model }) {
  const { label } = useDriveLocale();
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dlg = modal.current!;
    dlg.showModal();
    return () => dlg.close();
  }, []);
  const { scope, tab, lists, names, busy, review, selected, groups, info } = m;
  const pull = tab === 'receive',
    send = tab === 'send';
  const range =
    m.range === null ? null : pullRange(m.status?.receive ?? [], m.range);
  const rows =
    m.progressRows ??
    (range
      ? range.ready
      : send && review
        ? review.changes
        : send && m.fileIds
          ? lists.send.filter((c) => m.fileIds!.includes(c.id!))
          : lists[tab]);
  const selectable = !m.progress && (pull || !!review);
  const checked = (c: Change) =>
    range ? true : pull ? selected.has(c.choice!) : groups.has(c.group!);
  const selectedRows = selectable
    ? rows.filter((c) => (range || !c.reason) && checked(c))
    : [];
  const deletes = selectedRows.filter((c) => c.action === 'delete').length;
  const ordinary = rows.filter((c) => !c.reason && c.action !== 'delete');
  const all = ordinary.length > 0 && ordinary.every(checked);
  const toggleAll = () => {
    if (pull) m.choose(new Set(all ? [] : ordinary.map((c) => c.choice!)));
    else m.queue(new Set(all ? [] : ordinary.map((c) => c.group!)));
    m.allowDelete(false);
  };
  function toggle(c: Change, on: boolean) {
    if (pull) m.choose(pickIncoming(rows, selected, c, on));
    else {
      const next = new Set(groups);
      if (on) next.add(c.group!);
      else next.delete(c.group!);
      m.queue(next);
    }
    m.allowDelete(false);
  }
  const text = {
    create: label('신규', 'New'),
    update: label('변경', 'Update'),
    delete: pull ? label('휴지통 이동', 'Trash') : label('삭제', 'Delete'),
    add: label('추가', 'Add'),
    modify: label('수정', 'Modify'),
    move: label('이동', 'Move'),
    rename: label('이름 변경', 'Rename'),
  };
  const count = (...actions: Change['action'][]) =>
    rows.filter((c) => actions.includes(c.action) && (range || !c.reason))
      .length;
  const pending =
    info?.history.filter((h) => ['running', 'uncertain'].includes(h.status)) ??
    [];
  return (
    <dialog
      className="svn-unified"
      ref={modal}
      aria-labelledby="svn-review-title"
      onCancel={(e) => {
        e.preventDefault();
        m.close();
      }}
    >
      <header>
        <div>
          <h2 id="svn-review-title">
            {range
              ? m.range
                ? label('선택 경로 가져오기', 'Pull path')
                : label('전체 동기화', 'Sync all')
              : label('SVN 변경 검토', 'Review SVN changes')}
          </h2>
          <p>
            <GitBranch size={14} /> {scope.repository}{' '}
            {m.status?.revision != null
              ? 'r' + (review?.revision ?? m.status.revision)
              : ''}{' '}
            <ArrowDownUp size={14} /> {scope.name}
          </p>
        </div>
        <button
          className="svn-x"
          type="button"
          aria-label={label('닫기', 'Close')}
          disabled={busy && !m.progress}
          onClick={m.close}
        >
          <X size={18} />
        </button>
      </header>
      {m.progress ? (
        <SyncMeter progress={m.progress} />
      ) : range ? (
        <div className="svn-plan">
          <strong>
            {label('SVN → 드라이브', 'SVN → Drive')} · {m.range || scope.name}
          </strong>
          <p>
            {label(
              '아래 항목만 반영합니다. SVN 커밋은 실행하지 않습니다.',
              'Only the items below will be applied. No SVN commit.',
            )}
          </p>
          {!m.range && (
            <label>
              <input
                type="checkbox"
                disabled={busy || m.loading}
                checked={m.hidden}
                onChange={(e) => m.setHidden(e.target.checked)}
              />
              {label('숨김 파일·폴더 포함', 'Include hidden files and folders')}
            </label>
          )}
          {m.range && (
            <p>
              {label(
                '이 경로의 신규·변경 항목만 가져옵니다. 삭제는 제외됩니다.',
                'Only new and modified entries in this path. Deletions are excluded.',
              )}
            </p>
          )}
          {range.parents > 0 && (
            <p>
              {label(
                '필요한 상위 폴더 포함',
                'Required parent folders included',
              )}{' '}
              · {range.parents}
            </p>
          )}
          {range.pending.length > 0 && (
            <p>
              {label(
                '충돌 또는 제한으로 보류',
                'Conflicts or restrictions excluded',
              )}{' '}
              · {range.pending.length}
            </p>
          )}
          {deletes > 0 && (
            <p className="svn-delete" data-tone="delete">
              {label('휴지통 이동', 'Move to trash')} {deletes} ·{' '}
              {label(
                '하위 항목 처리 후 비어 있는 폴더만 이동합니다.',
                'Folders move only once empty.',
              )}
            </p>
          )}
        </div>
      ) : (
        <div
          className="svn-tabs"
          role="group"
          aria-label={label('변경 방향', 'Direction')}
        >
          {directions.map((d) => {
            const Icon = icons[d];
            return (
              <button
                key={d}
                data-tone={d}
                aria-pressed={tab === d}
                disabled={busy || !!review || !!m.fileIds}
                onClick={() => m.switchTab(d)}
              >
                <Icon size={16} />
                {names[d]}{' '}
                <b>
                  {m.fileIds && d === 'send' ? rows.length : lists[d].length}
                </b>
              </button>
            );
          })}
        </div>
      )}
      {m.notice && (
        <p aria-live="polite" className="svn-hint">
          {m.notice}
        </p>
      )}
      {m.error && !m.progress ? (
        <div className="svn-empty" role="alert">
          <p>{m.error}</p>
          <button disabled={busy} onClick={m.retry}>
            {label('다시 확인', 'Retry')}
          </button>
        </div>
      ) : (
        <>
          {pull && !range && !m.progress && (
            <div className="svn-options">
              <strong>{label('SVN → 드라이브', 'SVN → Drive')}</strong>
              <label>
                <input
                  type="checkbox"
                  checked={m.children}
                  disabled={busy || m.loading}
                  onChange={(e) => {
                    m.allowDelete(false);
                    m.setChildren(e.target.checked);
                  }}
                />
                {label('하위 폴더 포함', 'Subfolders')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={m.hidden}
                  disabled={busy || m.loading}
                  onChange={(e) => {
                    m.allowDelete(false);
                    m.setHidden(e.target.checked);
                  }}
                />
                {label('숨김 파일·폴더 포함', 'Hidden entries')}
              </label>
            </div>
          )}
          {send && m.fileIds && (
            <p className="svn-hint"><LocalizedUiText id="ui.review-selected-files-only-approve-reviewed"/></p>
          )}
          {send && (
            <div className="svn-options">
              <strong>{label('드라이브 → SVN', 'Drive → SVN')}</strong>
              <label>
                {label('내 계정', 'Account')}
                <Dropdown
                  value={m.account}
                  disabled={busy || !!review || m.loading}
                  onChange={(e) => m.chooseAccount(e.target.value)}
                >
                  {info?.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.username}
                    </option>
                  ))}
                </Dropdown>
              </label>
              <input
                type="text"
                maxLength={1000}
                placeholder={label('커밋 메시지', 'Commit message')}
                aria-label={label('커밋 메시지', 'Commit message')}
                value={m.message}
                disabled={busy || !!review}
                onChange={(e) => m.describe(e.target.value)}
              />
            </div>
          )}
          {send &&
            pending.map((h) => (
              <div key={h.id} className="svn-hint">
                {label(
                  '이전 커밋 결과 확인 필요',
                  'Previous commit unresolved',
                )}{' '}
                · {h.message}{' '}
                <button
                  disabled={busy}
                  onClick={() => m.run(() => m.decision(h.id, 'verify'))}
                >
                  {label('결과 확인', 'Check result')}
                </button>
              </div>
            ))}
          {send && review && (
            <p className="svn-hint">
              {label(
                '최신 목록에서 커밋할 항목을 선택하세요. 폴더 이동은 하위 변경과 함께 선택됩니다.',
                'Select changes from the refreshed list. Folder moves include their children.',
              )}
            </p>
          )}
          {tab === 'check' && (
            <p className="svn-hint">
              {label(
                '이 항목들은 자동으로 반영되지 않습니다. 사유를 확인하고 변경 후 다시 조회하세요.',
                'These entries are held. Resolve the issue and refresh.',
              )}
            </p>
          )}
          {m.loading && !m.progress ? (
            <div className="svn-empty" role="status">
              {label('변경 확인 중…', 'Checking changes…')}
            </div>
          ) : !rows.length ? (
            <div className="svn-empty">
              <CheckCircle2 size={30} />
              {pull
                ? label('가져올 변경이 없습니다.', 'Nothing to pull.')
                : send
                  ? label('커밋할 변경이 없습니다.', 'Nothing to commit.')
                  : label(
                      '확인이 필요한 항목이 없습니다.',
                      'Nothing needs attention.',
                    )}
            </div>
          ) : (
            <div
              className="svn-scroll"
              tabIndex={0}
              role="region"
              aria-label={label('변경 파일 목록', 'Changed files')}
            >
              <table>
                <thead>
                  <tr>
                    <th>
                      {selectable && !range && (
                        <input
                          type="checkbox"
                          aria-label={label(
                            '삭제 제외 전체 선택',
                            'Select all except deletions',
                          )}
                          checked={all}
                          ref={(el) => {
                            if (el)
                              el.indeterminate = !all && ordinary.some(checked);
                          }}
                          disabled={busy || !ordinary.length}
                          onChange={toggleAll}
                        />
                      )}
                    </th>
                    <th>{label('이름', 'Name')}</th>
                    <th>{label('크기', 'Size')}</th>
                    <th>
                      {tab === 'check'
                        ? label('보류 사유', 'Reason')
                        : label('변경 유형', 'Change')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c, i) => {
                    const cut = c.path.lastIndexOf('/'),
                      name = c.path.slice(cut + 1);
                    const note = [
                      c.from && c.from !== c.path
                        ? c.from + ' → ' + c.path
                        : c.path.slice(0, Math.max(cut, 0)),
                      c.author,
                      c.revision != null && c.revision >= 0
                        ? 'v' + c.revision
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <tr
                        key={c.path + i}
                        data-selected={(selectable && checked(c)) || undefined}
                      >
                        <td>
                          {selectable && !range && (
                            <input
                              type="checkbox"
                              aria-label={c.path}
                              disabled={busy || !!c.reason}
                              checked={checked(c)}
                              onChange={(e) => toggle(c, e.target.checked)}
                            />
                          )}
                        </td>
                        <td>
                          <div className="svn-row-name">
                            <span className="sync-item-icon">
                              {c.folder ? (
                                <DriveFolderIcon size={23} />
                              ) : (
                                <DocumentIcon name={name} />
                              )}
                            </span>
                            <span>
                              {name}
                              {note && <small>{note}</small>}
                            </span>
                          </div>
                        </td>
                        <td>
                          {c.folder || c.action === 'delete' || c.size == null
                            ? '—'
                            : c.size < 1024
                              ? c.size + ' B'
                              : c.size < 1048576
                                ? Math.ceil(c.size / 1024) + ' KB'
                                : (c.size / 1048576).toFixed(1) + ' MB'}
                        </td>
                        <td>
                          <span
                            className="svn-kind"
                            data-tone={
                              c.reason
                                ? 'check'
                                : c.action === 'delete'
                                  ? 'delete'
                                  : ['create', 'add'].includes(c.action)
                                    ? 'new'
                                    : tab
                            }
                          >
                            {range && c.afterChildren
                              ? label('하위 처리 후 이동', 'Trash last')
                              : c.reason || text[c.action]}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {deletes > 0 && !range && !m.progress && (
            <label className="svn-delete" data-tone="delete">
              <input
                type="checkbox"
                checked={m.deleteOK}
                disabled={busy}
                onChange={(e) => m.allowDelete(e.target.checked)}
              />
              {pull
                ? label('드라이브 휴지통으로 이동', 'Move to Drive trash')
                : label('SVN에서 삭제', 'Delete from SVN')}{' '}
              · {deletes}
            </label>
          )}
          <footer>
            <div>
              {busy && m.progress ? (
                <span>{label('SVN → 드라이브', 'SVN → Drive')}</span>
              ) : tab === 'check' ? (
                names.check + ' ' + rows.length
              ) : (
                <>
                  {label('신규', 'New')} {count('create', 'add')} ·{' '}
                  {label('변경', 'Changed')}{' '}
                  {count('move', 'rename', 'update', 'modify')} ·{' '}
                  {label('삭제', 'Delete')} {count('delete')}
                </>
              )}
            </div>
            <button
              disabled={busy && !m.progress}
              onClick={() =>
                review
                  ? m.run(() => m.decision(review.id, 'reject'))
                  : m.close()
              }
            >
              {m.progress
                ? label('백그라운드로 전환', 'Run in background')
                : review
                  ? label('검토 취소', 'Cancel review')
                  : label('닫기', 'Close')}
            </button>
            {m.progress ? (
              <button className="svn-primary" disabled>
                {label('동기화 중…', 'Syncing…')}
              </button>
            ) : range ? (
              <button
                className="svn-primary"
                disabled={busy || m.loading || !rows.length}
                onClick={m.receive}
              >
                {deletes
                  ? label('휴지통 이동 포함 · ', 'Includes trash · ')
                  : ''}
                {label('승인 및 반영', 'Approve and apply')} {rows.length}
              </button>
            ) : pull ? (
              <button
                className="svn-primary"
                disabled={
                  busy ||
                  m.loading ||
                  !selectedRows.length ||
                  (!!deletes && !m.deleteOK)
                }
                onClick={m.receive}
              >
                {label('선택 항목 가져오기', 'Pull selected')}{' '}
                {selectedRows.length}
              </button>
            ) : send ? (
              review ? (
                <button
                  className="svn-primary"
                  disabled={
                    busy || !selectedRows.length || (!!deletes && !m.deleteOK)
                  }
                  onClick={() => m.run(() => m.decision(review.id, 'approve'))}
                >
                  {label('승인 및 커밋', 'Approve and commit')}{' '}
                  {selectedRows.length}
                </button>
              ) : (
                <button
                  className="svn-primary"
                  disabled={
                    busy ||
                    !m.message.trim() ||
                    !rows.length ||
                    !!pending.length ||
                    m.loading
                  }
                  onClick={() => m.run(m.previewCommit)}
                >
                  {label('커밋 내용 확인', 'Review commit')}
                </button>
              )
            ) : (
              <button
                className="svn-primary"
                disabled={busy || m.loading}
                onClick={m.retry}
              >
                {label('다시 확인', 'Refresh')}
              </button>
            )}
          </footer>
        </>
      )}
    </dialog>
  );
}

type Entry = import('../team-drive/file-browser').Folder['entries'][number];

// Virtual entries are view models only. They never enter Drive selection or mutation state.
export function SvnListing({
  rows,
  include,
  accept,
  compare,
  children,
}: {
  rows: Entry[];
  include: boolean;
  accept: (e: Entry) => boolean;
  compare: (a: Entry, b: Entry) => number;
  children: (items: Entry[]) => ReactNode;
}) {
  const m = useContext(scopeContext);
  if (!include || !m?.status) return children(rows);
  const remote = m.status.receive;
  const placeholders: Entry[] = directRemote(remote, m.scope.prefix)
    .map((c) => ({
      id: 'svn-only:' + c.path,
      svnOnly: c.path,
      name: c.path.split('/').at(-1)!,
      folder: c.folder,
      size: c.folder ? null : c.size,
      registered_at: null,
      ...(c.folder
        ? {
            file_count: remote.filter(
              (x) =>
                !x.folder &&
                x.action === 'create' &&
                x.path.startsWith(c.path + '/'),
            ).length,
          }
        : {}),
    }))
    .filter(accept);
  return children(
    placeholders.length ? [...rows, ...placeholders].sort(compare) : rows,
  );
}
export function SvnRemoteEntry({
  item,
  children,
}: {
  item: Entry;
  children: ReactNode;
}) {
  const m = useContext(scopeContext);
  const { label } = useDriveLocale();
  if (!m || !item.svnOnly) return null;
  const path = item.svnOnly;
  return (
    <button
      type="button"
      className="svn-remote-open"
      disabled={!item.folder && !m.status?.canPull}
      aria-label={
        item.name +
        ' · ' +
        label('미가져옴', 'SVN only') +
        ' · ' +
        (item.folder
          ? label('폴더 탐색', 'Browse')
          : label('가져오기 검토', 'Review pull'))
      }
      onClick={() => (item.folder ? m.browse(path) : m.reviewRange(path))}
    >
      {children}
    </button>
  );
}
export function SvnItemPull({ item }: { item: Entry }) {
  const m = useContext(scopeContext);
  const { label } = useDriveLocale();
  if (
    m?.busy ||
    !m?.status?.canPull ||
    item.location ||
    (!item.folder && !item.svnOnly)
  )
    return null;
  const path =
    item.svnOnly ?? [m.scope.prefix, item.name].filter(Boolean).join('/');
  const range = pullRange(m.status.receive, path);
  if (
    !range.ready.some((c) => c.path === path || c.path.startsWith(path + '/'))
  )
    return null;
  const title = item.name + ' ' + label('가져오기 검토', 'Review pull');
  return (
    <button
      type="button"
      className="file-note-button svn-path-pull"
      title={title}
      aria-label={title}
      onClick={() => m.reviewRange(path)}
    >
      <Download size={16} />
    </button>
  );
}
export function SvnOnlyLabel() {
  const { label } = useDriveLocale();
  return (
    <span className="svn-only-label">
      <Cloud size={13} />
      {label('미가져옴', 'SVN only')}
    </span>
  );
}

function RemoteBrowser({ m, path }: { m: Model; path: string }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const { label } = useDriveLocale();
  useEffect(() => {
    const panel = dlg.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  const items = m.status?.receive ?? [];
  const entries = directRemote(items, path).sort(
    (x, y) =>
      Number(y.folder) - Number(x.folder) ||
      x.path.localeCompare(y.path, 'ko', { numeric: true }),
  );
  const parts = path.split('/');
  const pullable = (p: string) =>
    m.status?.canPull &&
    items.some(
      (c) => !c.reason && (c.path === p || c.path.startsWith(p + '/')),
    );
  const exit = () => m.browse(null);
  return (
    <dialog
      ref={dlg}
      aria-label={label('SVN 폴더 탐색', 'Browse SVN folder')}
      className="svn-unified svn-browser"
      onCancel={exit}
    >
      <header>
        <div>
          <h2>{label('SVN 폴더 탐색', 'Browse SVN folder')}</h2>
          <p>
            {label(
              '아직 드라이브에 저장되지 않은 항목입니다.',
              'These entries are not yet on the drive.',
            )}
          </p>
        </div>
        <button
          className="svn-x"
          onClick={exit}
          aria-label={label('닫기', 'Close')}
        >
          <X size={18} />
        </button>
      </header>
      <nav aria-label={label('SVN 폴더 경로', 'SVN path')}>
        <button onClick={exit}>
          {m.scope.name}
          {m.scope.prefix && ' / ' + m.scope.prefix}
        </button>
        {parts.map((part, i) => {
          const target = parts.slice(0, i + 1).join('/');
          if (
            m.scope.prefix &&
            (target === m.scope.prefix ||
              m.scope.prefix.startsWith(target + '/'))
          )
            return null;
          return (
            <span key={target}>
              <ChevronRight size={14} />
              {i === parts.length - 1 ? (
                <strong>{part}</strong>
              ) : (
                <button onClick={() => m.browse(target)}>{part}</button>
              )}
            </span>
          );
        })}
      </nav>
      <div className="svn-browser-rows" key={path}>
        {!entries.length && (
          <p>{label('하위 항목이 없습니다.', 'Empty folder')}</p>
        )}
        {entries.map((c) => {
          const name = c.path.split('/').at(-1)!;
          const count = items.filter((x) =>
            x.path.startsWith(c.path + '/'),
          ).length;
          return (
            <div key={c.path}>
              <button
                className="svn-browser-name"
                title={name}
                disabled={!c.folder && !pullable(c.path)}
                onClick={() =>
                  c.folder ? m.browse(c.path) : m.reviewRange(c.path)
                }
              >
                <span className="sync-item-icon">
                  {c.folder ? (
                    <DriveFolderIcon size={23} />
                  ) : (
                    <DocumentIcon name={name} />
                  )}
                </span>
                <span>
                  {name}
                  <small>
                    {c.reason ||
                      (c.folder
                        ? label(
                            '하위 항목 ' + count + '개',
                            count + ' descendants',
                          )
                        : Math.ceil(c.size / 1024) + ' KB')}
                  </small>
                </span>
                {c.folder && <ChevronRight size={15} />}
              </button>
              {pullable(c.path) && (
                <button
                  aria-label={
                    name + ' ' + label('가져오기 검토', 'Review pull')
                  }
                  onClick={() => m.reviewRange(c.path)}
                >
                  <Download size={14} />
                  {label('가져오기', 'Pull')}
                </button>
              )}
            </div>
          );
        })}
      </div>
      <footer>
        <div>
          {entries.length}
          {label('개 항목', ' entries')}
        </div>
        <button onClick={exit}>{label('닫기', 'Close')}</button>
        <button
          className="svn-primary"
          disabled={!pullable(path)}
          onClick={() => m.reviewRange(path)}
        >
          {label('이 폴더 가져오기', 'Pull this folder')}
        </button>
      </footer>
    </dialog>
  );
}
