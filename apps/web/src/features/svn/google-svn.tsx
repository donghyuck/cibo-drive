import {SvnFileUpdate} from './svn-file-update';
import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from '../../shared/i18n/drive-language';
import { CommitPanel, useGoogleCommit } from './google-commit';
import {
  GoogleProgress,
  GoogleTaskNotice,
  useGoogleTask,
  type GoogleTask,
} from './google-sync-task';
import { DocumentIcon } from '../reader/document-art';
import { DriveFolderIcon } from '../workspace/drive-folder-icon';
import { GoogleReviewSwitch, GoogleCommitAccess } from '../workspace/google-review-access';
import { useAnchoredPopover } from '../../shared/ui/anchored-popover';
import { useEffect, useRef, useState } from 'react';
import {
  GitBranch,
  Settings,
  ArrowDown,
  ArrowUp,
  AlertTriangle,
  Check,
  RefreshCw,
  Folder,
  Link2,
  X,
} from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import { SvnDirectoryPicker } from './svn-directory-picker';
import { fileSize } from '../team-drive/file-table';

export type GoogleBinding = {
  task?: GoogleTask;
  id: string;
  reviewEnabled: boolean;
  ignore?: string[];
  generation?: string | null;
  folderId: string;
  folderName: string;
  address: string;
  path: string;
};
type Repo = { id: string; address: string; username: string };
const categories = ['receive', 'send', 'check', 'same'] as const;
type Tone = (typeof categories)[number];
const labels = {
  receive: '가져오기',
  replace: '백업 후 덮어쓰기',
  copy: '새 파일로 가져오기',
  stage: '커밋 후보에 추가',
  drivePath: 'Drive 경로 유지 · SVN 이동 후보',
  svnPath: 'SVN 경로로 Drive 이동',
  unstage: '후보에서 제외',
  restore: '복구본 만들기',
};
type Action = keyof typeof labels;
const groups = {
  all: '전체 작업',
  svnPath: 'SVN 경로 기준',
  drivePath: 'Drive 경로 기준',
  copy: '새 파일로 받기',
  stage: '커밋 후보',
  hold: '직접 확인',
};
type AdviceGroup = keyof typeof groups;
export type Choice = { path: string; action: Action };
export type Outcome = Choice & { ok: boolean; message?: string; name?: string };
type Row = {
  physical?: string;
  duplicate?: boolean;
  actions?: Action[];
  path: string;
  folder: boolean;
  status: Tone;
  reason: string;
  driveSize: number | null;
  svnSize: number | null;
  driveId?: string;
  pairedPath?: string;
  recommendation?: { title: string; reason: string; action?: Action };
};
type Result = {
  rows: Row[];
  checkedAt: string;
  snapshot: string;
  writable: boolean;
  staged: { path: string; target: string; from?: string; stale: boolean }[];
  backups: { path: string; id: string; at: string }[];
};
const icons = {
  receive: ArrowDown,
  send: ArrowUp,
  check: AlertTriangle,
  same: Check,
};
const names = {
  receive: '받을 변경',
  send: '보낼 변경',
  check: '확인 필요',
  same: '동일',
};
function repoName(address: string) {
  const u = new URL(address);
  return decodeURIComponent(
    u.pathname.split('/').filter(Boolean).at(-1) ?? u.hostname,
  );
}
type Target = {
  path: string;
  root: string;
  folder: string;
  name: string;
  binding?: GoogleBinding | null;
  syncWritable?: boolean;
};
export function useGoogleSvn(target: Target | undefined, revision?: number) {
  const [version, reload] = useState(0);
  const endpoint =
    target?.binding && target.binding.task?.status !== 'running'
      ? target.path +
        '/svn/' +
        target.binding.id +
        '/compare?' +
        new URLSearchParams({ root: target.root })
      : '';
  const cacheKey = JSON.stringify([
    endpoint,
    target?.binding?.generation,
    target?.syncWritable,
  ]);
  const key = JSON.stringify([cacheKey, revision, version]);
  type Cached = { result: Result; at: number };
  const [state, setState] = useState<{
    key: string;
    result?: Result;
    error?: string;
    updating?: boolean;
  }>();
  const cache = useRef(new Map<string, Cached>());
  const pending = useRef(new Map<string, Promise<Result>>());
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current !== revision) {
      cache.current.clear();
      lastRevision.current = revision;
    }
    if (!endpoint) {
      setState(undefined);
      return;
    }
    let active = true;
    const requests = pending.current;
    const results = cache.current;
    const hit = results.get(cacheKey);
    const age = hit ? Date.now() - hit.at : Infinity;
    const recent = age < 120000 ? hit?.result : undefined;
    if (recent && age < 30000) {
      setState({ key, result: recent });
      return;
    }
    let request = requests.get(key);
    if (!request) {
      request = api(endpoint, { method: 'POST' }).finally(() =>
        requests.delete(key),
      );
      requests.set(key, request);
    }
    setState({ key, result: recent, updating: true });
    void request
      .then((result) => {
        if (!active) return;
        if (results.size >= 6) results.delete(results.keys().next().value!);
        results.set(cacheKey, { result, at: Date.now() });
        setState({ key, result });
      })
      .catch((e) => {
        results.delete(cacheKey);
        if (active) setState({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [endpoint, key, revision, cacheKey]);
  const current = state?.key === key ? state : undefined;
  const allRows = current?.result?.rows ?? [];
  // Keep the server's full snapshot for conflict checks. Only display descendants
  // of the current Drive folder, resolved by its stable ID, never by basename.
  const inherited =
    target?.binding && target.folder !== target.binding.folderId;
  const directory = inherited
    ? allRows.find(
        (r) => r.folder && !r.duplicate && r.driveId === target.folder,
      )
    : undefined;
  const prefix = directory ? directory.path + '/' : '';
  const inside = (path: string) =>
    !inherited || (!!prefix && path.normalize('NFC').startsWith(prefix));
  const rows: Row[] = !inherited
    ? allRows
    : allRows
        .filter((r) => inside(r.path))
        .map((r) => {
          if (!r.pairedPath || inside(r.pairedPath)) return r;
          return {
            ...r,
            pairedPath: undefined,
            actions: [],
            recommendation: {
              title: '상위 연결 폴더에서 확인',
              reason: '이동 후보의 다른 경로가 현재 폴더 밖에 있습니다.',
            },
          };
        });
  const [direct, setDirect] = useState<{
    ids: string[];
    replace?: {path:string;snapshot:string};
    binding: string;
    folder: string;
  }>();
  const outgoing = new Set(
    rows
      .filter(
        (r) =>
          r.status === 'send' &&
          !r.pairedPath &&
          !r.folder &&
          !r.duplicate &&
          r.actions?.includes('stage'),
      )
      .map((r) => r.driveId),
  );
  function requestCommit(ids: string[]) {
    if (target?.binding && ids.length)
      setDirect({ ids, binding: target.binding.id, folder: target.folder });
  }
  function updateButton(entry:{id:string;name:string;folder:boolean;available?:boolean},row=true){
    const binding=target?.binding, result=current?.result;
    if(!binding||!result?.writable||current?.updating||entry.folder||entry.available===false)return null;
    const change=rows.find(r=>r.driveId===entry.id&&!r.folder&&!r.duplicate&&!r.pairedPath&&
      (r.status==='receive'||r.status==='check')&&r.actions?.includes('replace'));
    if(!change)return null;
    return <SvnFileUpdate google row={row} name={entry.name} path={change.path}
      conflict={change.status==='check'} snapshot={result.snapshot}
      onApprove={()=>setDirect({binding:binding.id,folder:target!.folder,ids:[entry.id],
        replace:{path:change.path,snapshot:result.snapshot}})}/>;
  }
  function commitButton(entry: { id: string; name: string; folder: boolean }) {
    if (!target?.binding || entry.folder || !outgoing.has(entry.id))
      return null;
    return (
      <button
        className="direct-svn-commit"
        type="button"
        aria-label={entry.name + ' SVN 커밋'}
        title="이 파일만 SVN 커밋 검토"
        onClick={(e) => {
          e.stopPropagation();
          requestCommit([entry.id]);
        }}
      >
        <ArrowUp size={14} /><LocalizedUiText id="ui.commit"/></button>
    );
  }
  const [notice, setNotice] = useState<{
    scope: string;
    name: string;
    tone: Tone;
    items: Row[];
  }>();
  const noticeScope = JSON.stringify([endpoint, target?.folder]);
  function badge(entry: { id: string; name: string; folder: boolean }) {
    const item = rows.find((r) => r.driveId === entry.id);
    if (!item) return null;
    const changes = entry.folder
      ? rows.filter(
          (r) =>
            r.status !== 'same' &&
            (r === item || r.path.startsWith(item.path + '/')),
        )
      : [item];
    if (!changes.some((r) => r.status !== 'same')) return null;
    return (
      <span className="svn-marks">
        {categories.slice(0, 3).map((tone) => {
          const n = changes.filter((r) => r.status === tone).length;
          const Icon = icons[tone];
          return n ? (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={entry.name + ' SVN ' + names[tone] + ' 상세'}
              onClick={(e) => {
                e.stopPropagation();
                setNotice({
                  scope: noticeScope,
                  name: entry.name,
                  tone,
                  items: changes.filter((r) => r.status === tone),
                });
              }}
              key={tone}
              className="svn-mark"
              data-tone={tone}
              title={names[tone] + ' ' + n}
            >
              <Icon size={12} />
              {entry.folder ? n : null}
            </button>
          ) : null;
        })}
      </span>
    );
  }
  return {
    target,
    result: current?.result,
    rows,
    badge,
    notice: notice?.scope === noticeScope ? notice : undefined,
    dismissNotice: () => setNotice(undefined),
    commitButton,
    updateButton,
    outgoing,
    requestCommit,
    direct,
    setDirect,
    checkedAt: current?.result?.checkedAt,
    error:
      current?.error ??
      (inherited && current?.result && !directory
        ? '현재 폴더의 비교 경로를 확인할 수 없습니다. 상위 연결 폴더에서 다시 비교하세요.'
        : undefined),
    loading: !!endpoint && !current?.result && !current?.error,
    updating: !!current?.updating,
    refresh: () => {
      cache.current.delete(cacheKey);
      reload((n) => n + 1);
    },
  };
}

function ChangeNotice({
  notice,
  close,
}: {
  notice: NonNullable<ReturnType<typeof useGoogleSvn>['notice']>;
  close: () => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const panel = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = panel.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const Icon = icons[notice.tone];
  return (
    <dialog
      ref={panel}
      className="svn-unified svn-change-notice"
      aria-labelledby="svn-change-title"
      onCancel={close}
    >
      <header>
        <div>
          <h2 id="svn-change-title" data-tone={notice.tone}>
            <Icon size={18} />
            SVN {names[notice.tone]}
          </h2>
          <p>{notice.name}</p>
        </div>
        <button
          className="svn-x"
          type="button"
          aria-label={localizedUi("ui.close")}
          onClick={close}
        >
          <X size={16} />
        </button>
      </header>
      <section>
        {notice.items.map((row) => (
          <article key={row.path}>
            {row.path !== notice.name && <small>{row.path}</small>}
            {row.pairedPath && <small><LocalizedUiText id="ui.related-path"/> {row.pairedPath}</small>}
            <strong>{row.reason}</strong>
            {row.recommendation && (
              <>
                <b><LocalizedUiText id="ui.recommended-action"/> {row.recommendation.title}</b>
                <p>{row.recommendation.reason}</p>
              </>
            )}
          </article>
        ))}
      </section>
      <footer>
        <button type="button" onClick={close}><LocalizedUiText id="ui.confirm"/></button>
      </footer>
    </dialog>
  );
}

export function GoogleSvnBar({
  model,
  changed,
  reviewChanged,
}: {
  model: ReturnType<typeof useGoogleSvn>;
  changed: () => void;
  reviewChanged: (id: string, enabled: boolean) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const { label,language } = useDriveLocale();
  const { target, rows, error, loading, refresh, checkedAt } = model;
  const menu = useAnchoredPopover('end');
  const dialog = useRef<HTMLDialogElement>(null);
  const [repos, setRepos] = useState<Repo[]>(),
    [repo, setRepo] = useState<Repo>();
  const [directory, select] = useState<string | null>(null);
  const [editAccess,setEditAccess]=useState(false);
  const [mode, show] = useState<'link' | 'review' | 'remove' | 'ignore'>();
  const [tab, setTab] = useState<Tone>('receive'),
    [q, search] = useState('');
  const [busy, setBusy] = useState(false),
    [failure, fail] = useState('');
  const [group, setGroup] = useState<AdviceGroup>('all');
  const [rules, setRules] = useState('');
  const [step, setStep] = useState<
    | 'choose'
    | 'confirm'
    | 'commit'
    | 'staged'
    | 'backups'
    | 'done'
    | 'authorize'
  >('choose');
  const [choices, setChoices] = useState<Choice[]>([]);
  const sync = useGoogleTask(
    target?.binding ? target.path + '/svn/' + target.binding.id : '',
    target?.root ?? '',
    target?.binding?.task,
    !!mode,
    changed,
  );
  const commit = useGoogleCommit(
    target?.binding ? target.path + '/svn/' + target.binding.id : '',
    target?.root ?? '',
    changed,
  );
  const [fileIds, setFileIds] = useState<string[]>();
  useEffect(() => {
    const direct = model.direct;
    if (!direct) return;
    model.setDirect(undefined);
    if (
      direct.binding !== target?.binding?.id ||
      direct.folder !== target.folder
    )
      return;
    if(direct.replace){
      if(sync.active||model.result?.snapshot!==direct.replace.snapshot||!model.result?.writable)return;
      setFileIds(undefined);
      setChoices([]);
      showTask();
      void sync.start(direct.replace.snapshot,[{path:direct.replace.path,action:'replace'}]);
      return;
    }
    setFileIds(direct.ids);
    setChoices([]);
    fail('');
    setStep('commit');
    show('review');
  }, [model.direct, target?.binding?.id, target?.folder]);
  const outcomes = sync.task?.results ?? [];
  const taskChoices = sync.task?.choices ?? [];
  function showTask() {
    fail('');
    setStep('done');
    show('review');
  }
  const [snapshot, setSnapshot] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!mode) return;
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, [mode]);
  useEffect(() => {
    if (mode !== 'link') return;
    const controller = new AbortController();
    setRepos(undefined);
    fail('');
    api('personal-svn', { signal: controller.signal })
      .then((v) => {
        if (!controller.signal.aborted) setRepos(v.connections);
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      });
    return () => controller.abort();
  }, [mode, attempt]);
  if (!target) return null;
  const { binding, path, root, folder, name } = target;
  const rootLink = binding?.folderId === folder;
  const result = model.result;
  const staged = rootLink ? (result?.staged ?? []) : [],
    backups = rootLink ? (result?.backups ?? []) : [];
  const requiresWrite = (action: Action) =>
    !['stage', 'drivePath', 'unstage'].includes(action);
  function choose(path: string, action: Action | '') {
    setChoices((old) => [
      ...old.filter((c) => c.path !== path),
      ...(action ? [{ path, action }] : []),
    ]);
    fail('');
  }
  function apply() {
    if (
      busy ||
      sync.active ||
      !binding ||
      !!error ||
      !snapshot ||
      snapshot !== result?.snapshot
    )
      return;
    showTask();
    void sync.start(snapshot, choices);
  }
  async function authorize() {
    setBusy(true);
    try {
      const response = await post('personal-drives/start', {
        provider: 'google',
        upgradeDrive: path.split('/').at(-1),
      });
      if (response.alreadyWritable) {
        show(undefined);
        changed();
        return;
      }
      window.location.assign(response.url);
    } catch (e) {
      fail((e as Error).message);
      setBusy(false);
    }
  }
  const counts = (tone: Tone) =>
    rows.filter((row) => row.status === tone).length;
  const pairs = new Map(
    rows
      .filter((row) => row.pairedPath && !row.driveId)
      .map((row) => [row.path, row]),
  );
  // Only unambiguous new items; never choose a replacement or move by default.
  const pendingPaths = new Set(staged.map((c) => c.path));
  const bulk: Choice[] = [];
  for (const row of rows) {
    if (
      row.status !== tab ||
      row.pairedPath ||
      row.duplicate ||
      pendingPaths.has(row.path)
    )
      continue;
    if (
      row.status === 'receive' &&
      result?.writable &&
      row.actions?.includes('receive')
    )
      bulk.push({ path: row.path, action: 'receive' });
    if (
      row.status === 'send' &&
      row.svnSize === null &&
      row.actions?.includes('stage')
    )
      bulk.push({ path: row.path, action: 'stage' });
  }
  const visibleChecks = rows.filter(
    (row) => row.status === 'check' && (!row.pairedPath || !!row.driveId),
  );
  const adviceGroup = (row: Row) => row.recommendation?.action ?? 'hold';
  const filtered = rows.filter(
    (row) =>
      row.status === tab &&
      (tab !== 'check' || group === 'all' || adviceGroup(row) === group) &&
      (!row.pairedPath || !!row.driveId) &&
      [row.path, row.pairedPath].some((path) =>
        path?.toLowerCase().includes(q.trim().toLowerCase()),
      ),
  );
  const receivable = filtered.filter((r) => r.actions?.includes('receive'));
  const picked = (path: string) =>
    choices.some((c) => c.path === path && c.action === 'receive');
  const allPicked =
    receivable.length > 0 && receivable.every((r) => picked(r.path));
  const receiveOnly =
    choices.length > 0 && choices.every((c) => c.action === 'receive');
  function selectReceives(on: boolean) {
    const paths = new Set(receivable.map((r) => r.path));
    setChoices((old) => [
      ...old.filter((c) => !paths.has(c.path)),
      ...(on
        ? receivable.map((r) => ({ path: r.path, action: 'receive' as const }))
        : []),
    ]);
  }
  const connection = binding
    ? [repoName(binding.address), binding.path].filter(Boolean).join('/')
    : null;
  function exclusions(item?: Pick<Row, 'path' | 'folder' | 'pairedPath'>) {
    menu.close();
    fail('');
    if (
      mode === 'review' &&
      choices.length &&
      !window.confirm(
        '제외 목록을 열면 아직 실행하지 않은 선택이 초기화됩니다. 계속할까요?',
      )
    )
      return;
    setChoices([]);
    const list = new Set(binding?.ignore ?? []);
    if (item) {
      list.add('/' + item.path + (item.folder ? '/' : ''));
      if (item.pairedPath) list.add('/' + item.pairedPath);
    }
    setRules([...list].join('\n'));
    show('ignore');
  }
  function review(tone?: Tone) {
    setTab(tone ?? categories.find((t) => counts(t)) ?? 'same');
    search('');
    fail('');
    setFileIds(undefined);
    setStep('choose');
    setGroup('all');
    setChoices([]);
    setSnapshot(result?.snapshot ?? '');
    show('review');
  }
  function close() {
    if (!busy) {
      setFileIds(undefined);
      show(undefined);
      fail('');
      select(null);
      setRepo(undefined);
    }
  }
  async function save() {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      if (mode === 'ignore' && binding) {
        await post(
          path +
            '/svn/' +
            binding.id +
            '/ignore?' +
            new URLSearchParams({ root }),
          {
            rules: rules
              .split('\n')
              .map((r) => r.trim())
              .filter(Boolean),
            generation: binding.generation ?? null,
          },
        );
      } else if (mode === 'remove' && binding) {
        await api(
          path + '/svn/' + binding.id + '?' + new URLSearchParams({ root }),
          { method: 'DELETE' },
        );
      } else if (mode === 'link' && repo && directory !== null) {
        await post(path + '/svn?' + new URLSearchParams({ root, folder }), {
          connectionId: repo.id,
          path: directory,
        });
      } else return;
      show(undefined);
      changed();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {model.notice && (
        <ChangeNotice notice={model.notice} close={model.dismissNotice} />
      )}
      {binding ? (
        <section
          className={sync.active ? 'svn-bar syncing' : 'svn-bar'}
          aria-label={localizedUi("ui.svn-change-status")}
        >
          <div className="svn-origin">
            <GitBranch size={16} />
            <strong>SVN</strong>
            {checkedAt && !sync.active && (
              <time
                dateTime={checkedAt}
                title={new Date(checkedAt).toLocaleString(language)}
              >
                {model.updating
                  ? localizedUi("ui.refreshing")
                  : new Date(checkedAt).toLocaleTimeString(language) + localizedUi("ui.base-3")}
              </time>
            )}
            <span title={binding.address + ' / ' + binding.path}>
              {connection}
            </span>
          </div>
          {sync.active && sync.task ? (
            <>
              <GoogleProgress task={sync.task} offline={sync.offline} />
              <button className="svn-primary" type="button" onClick={showTask}><LocalizedUiText id="ui.progress"/></button>
            </>
          ) : (
            <>
              <div className="svn-totals" aria-live="polite">
                {loading ? (
                  <span className="svn-loading"><LocalizedUiText id="ui.checking-changes"/></span>
                ) : error ? (
                  <span data-tone="check"><LocalizedUiText id="ui.comparison-incomplete"/></span>
                ) : (
                  categories.slice(0, 3).map((tone) => {
                    const Icon = icons[tone];
                    return (
                      <button
                        key={tone}
                        data-tone={tone}
                        data-empty={!counts(tone)}
                        onClick={() => review(tone)}
                      >
                        <Icon size={16} />
                        {names[tone]} <b>{counts(tone)}</b>
                      </button>
                    );
                  })
                )}
              </div>
              <div className="svn-controls google-svn-controls">
                <GoogleReviewSwitch
                  key={binding.id}
                  path={path}
                  id={binding.id}
                  root={root}
                  name={binding.folderName}
                  enabled={binding.reviewEnabled}
                  inherited={!rootLink}
                  changed={(value) => reviewChanged(binding.id, value)}
                />
                <button
                  className="svn-refresh"
                  aria-label={localizedUi("ui.compare-svn-again")}
                  disabled={loading || model.updating}
                  onClick={sync.task?.status === 'unknown' ? changed : refresh}
                >
                  <RefreshCw size={16} />
                </button>
                <button
                  className="svn-primary"
                  disabled={
                    loading || !!error || sync.task?.status === 'unknown'
                  }
                  onClick={() => review()}
                ><LocalizedUiText id="ui.sync"/></button>
                <button
                  type="button"
                  onClick={() => {
                    fail('');
                    setChoices([]);
                    setFileIds(undefined);
                    setStep('commit');
                    show('review');
                  }}
                >
                  {commit.active ? localizedUi("ui.commit-progress") : localizedUi("ui.svn-commit")}
                </button>
                <button type="button" onClick={() => exclusions()}><LocalizedUiText id="ui.exclude-from-sync"/> {binding.ignore?.length ?? 0}
                </button>
                {rootLink && (
                  <>
                    <button
                      type="button"
                      className="svn-refresh"
                      ref={menu.trigger}
                      popoverTarget={menu.id}
                      aria-expanded={menu.open}
                      aria-controls={menu.id}
                      aria-label={label(
                        'SVN 연결 설정',
                        'SVN connection settings',
                      )}
                      title={label('SVN 연결 설정', 'SVN connection settings')}
                    >
                      <Settings size={16} />
                    </button>
                    <div
                      ref={menu.panel}
                      id={menu.id}
                      popover="auto"
                      className="svn-settings-menu"
                      onToggle={(e) =>
                        menu.setOpen(e.currentTarget.matches(':popover-open'))
                      }
                    >
                      <button type="button" onClick={() => exclusions()}><LocalizedUiText id="ui.sync-exclusions"/></button>
                      <button type="button" disabled={commit.active||sync.active}
                        onClick={()=>{menu.close();setEditAccess(true)}}><LocalizedUiText id="ui.svn-commit-permission"/></button>
                      <button
                        type="button"
                        onClick={() => {
                          menu.close();
                          show('remove');
                        }}
                      ><LocalizedUiText id="ui.disconnect-svn"/></button>
                    </div>
                  </>
                )}
              </div>
              {commit.text && <small role="status">{commit.text}</small>}
              {sync.task && (
                <GoogleTaskNotice
                  task={sync.task}
                  open={showTask}
                  dismiss={sync.dismiss}
                />
              )}
            </>
          )}
          {!rootLink && (
            <small><LocalizedUiText id="ui.current-folder-and-children-parent-folder"/>{binding.folderName}<LocalizedUiText id="ui.exclusion-rules"/> {binding.ignore?.length ?? 0}<LocalizedUiText id="ui.inherited-2" englishLeadingSpace/></small>
          )}
          {error && <small role="alert"><UiMessage text={error}/></small>}
        </section>
      ) : (
        <div className="google-svn-start">
          <button
            type="button"
            title={localizedUi("ui.svn-connection")}
            aria-label={localizedUi("ui.svn-connection")}
            onClick={() => show('link')}
          >
            <Link2 size={15} /> <span>{label('SVN 연결', 'Connect SVN')}</span>
          </button>
        </div>
      )}
      {editAccess && binding && rootLink && <GoogleCommitAccess key={binding.id} path={path} root={root}
        id={binding.id} name={binding.folderName??name} close={()=>setEditAccess(false)} changed={changed}/>}
      {mode && (
        <dialog
          ref={dialog}
          className={'svn-unified google-svn ' + mode}
          data-step={mode === 'review' ? step : undefined}
          aria-labelledby="google-svn-title"
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
        >
          <header>
            <div>
              <h2 id="google-svn-title">
                {mode === 'link'
                  ? localizedUi("ui.svn-connection")
                  : mode === 'ignore'
                    ? localizedUi("ui.sync-exclusions")
                    : mode === 'remove'
                      ? localizedUi("ui.disconnect-svn")
                      : {
                          choose: localizedUi("ui.svn-sync"),
                          confirm: localizedUi("ui.review-selected-actions"),
                          backups: localizedUi("ui.google-drive-backup"),
                          staged: localizedUi("ui.svn-commit-candidates"),
                          commit: fileIds ? localizedUi("ui.file-svn-commit") : localizedUi("ui.svn-commit"),
                          authorize: localizedUi("ui.google-drive-write-access"),
                          done: sync.active ? localizedUi("ui.sync-progress-2") : localizedUi("ui.operation-results"),
                        }[step]}
              </h2>
              <p>
                <Folder size={15} />
                Google Drive ·{' '}
                {mode === 'review' && step !== 'commit'
                  ? name
                  : (binding?.folderName ?? name)}
                {connection && ' ↔ ' + connection}
              </p>
            </div>
            <button
              className="svn-x"
              aria-label={localizedUi("ui.close")}
              disabled={busy}
              onClick={close}
            >
              <X size={17} />
            </button>
          </header>
          {mode === 'link' ? (
            <>
              <label><LocalizedUiText id="ui.repository"/><Dropdown
                  aria-label={localizedUi("ui.svn-repository")}
                  disabled={busy || !repos?.length}
                  value={repo?.id ?? ''}
                  onChange={(e) => {
                    setRepo(repos?.find((r) => r.id === e.target.value));
                    select(null);
                    fail('');
                  }}
                >
                  <option value="">
                    {!repos ? localizedUi("ui.checking-connections") : localizedUi("ui.select-repository")}
                  </option>
                  {repos?.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.address} · {r.username || localizedUi("ui.anonymous")}
                    </option>
                  ))}
                </Dropdown>
              </label>
              <div className="repository-picker">
                <strong><LocalizedUiText id="ui.svn-folder"/></strong>
                {repo ? (
                  <ul className="svn-folder-tree">
                    <SvnDirectoryPicker
                      key={repo.id}
                      root
                      connectionId={repo.id}
                      name={repoName(repo.address)}
                      path=""
                      selected={directory}
                      select={select}
                    />
                  </ul>
                ) : (
                  <p>
                    {repos?.length === 0
                      ? localizedUi("ui.connect-an-svn-account-in-plugins")
                      : localizedUi("ui.choose-a-registered-repository-to-see")}
                  </p>
                )}
              </div>
              <div
                className="svn-selection"
                aria-live="polite"
                aria-atomic="true"
              >
                <strong><LocalizedUiText id="ui.selected-path"/></strong>
                <span>
                  {repo && directory !== null
                    ? [repoName(repo.address), directory]
                        .filter(Boolean)
                        .join('/')
                    : localizedUi("ui.choose-an-svn-folder-to-link")}
                </span>
              </div>
              <p className="svn-hint"><LocalizedUiText id="ui.compare-subfolders-and-files-excluding-hidden"/></p>
            </>
          ) : mode === 'ignore' ? (
            <div className="sync-ignore">
              <p><LocalizedUiText id="ui.linked-folder"/>{binding?.folderName ?? name}<LocalizedUiText id="ui.and-all-descendants-are-excluded-from"/></p>
              <label htmlFor="sync-exclusions"><LocalizedUiText id="ui.exclusion-rules-one-per-line"/></label>
              <textarea
                id="sync-exclusions"
                spellCheck={false}
                value={rules}
                onChange={(e) => setRules(e.target.value)}
                placeholder={'임시작업/\n*.tmp\n/03. 보고/초안.docx'}
              />
              <small><LocalizedUiText id="ui.for-example-temp-excludes-matching-folders"/></small>
            </div>
          ) : mode === 'remove' ? (
            <p><LocalizedUiText id="ui.remove-this-folder-s-svn-connection"/></p>
          ) : step === 'authorize' ? (
            <div className="sync-choices">
              <p><LocalizedUiText id="ui.select-the-same-google-account-full"/></p>
              <p><LocalizedUiText id="ui.granting-access-does-not-run-operations"/></p>
            </div>
          ) : step === 'staged' || step === 'commit' ? (
            <div className="sync-choices">
              {step === 'commit' && !fileIds && !rootLink && (
                <p><LocalizedUiText id="ui.review-the-entire-linked-parent-folder"/>{binding?.folderName}<LocalizedUiText id="ui.only-selected-items-are-committed"/></p>
              )}
              <CommitPanel
                key={commit.url + commit.query}
                fileIds={step === 'commit' ? fileIds : undefined}
                autoPreview={step === 'commit'}
                commit={commit}
                exclude={(e) =>
                  exclusions({
                    path: e.path,
                    folder: e.folder,
                    pairedPath: e.from,
                  })
                }
              />
              {step === 'staged' && staged.length > 0 && (
                <p><LocalizedUiText id="ui.saved-candidates-remove-from-candidates-or"/></p>
              )}
              {step === 'staged' &&
                staged.map((c) => (
                  <div key={c.path}>
                    <span>
                      {c.from ? c.from + ' → ' : ''}
                      {c.target}
                      {c.stale && localizedUi("ui.review-again")}
                    </span>
                    <button
                      onClick={() => {
                        setChoices([{ path: c.path, action: 'unstage' }]);
                        setStep('confirm');
                      }}
                    ><LocalizedUiText id="ui.remove-from-candidates"/></button>
                    {!/[*\n]/.test(c.path + (c.from ?? '')) && (
                      <button
                        onClick={() =>
                          exclusions({
                            path: c.path,
                            folder: !!result?.rows.find(
                              (r) => r.path === c.path,
                            )?.folder,
                            pairedPath: c.from,
                          })
                        }
                      ><LocalizedUiText id="ui.exclude-from-sync"/></button>
                    )}
                  </div>
                ))}
            </div>
          ) : step === 'backups' ? (
            <div className="sync-choices">
              <p><LocalizedUiText id="ui.keep-the-existing-file-and-create"/></p>
              {backups.map((b) => (
                <div key={b.id}>
                  <span>
                    {b.path}
                    <small>{new Date(b.at).toLocaleString(language)}</small>
                  </span>
                  <button
                    disabled={!result?.writable}
                    onClick={() => {
                      setChoices([{ path: b.id, action: 'restore' }]);
                      setStep('confirm');
                    }}
                  ><LocalizedUiText id="ui.create-restored-copy"/></button>
                </div>
              ))}
            </div>
          ) : step === 'confirm' ? (
            <div className="sync-choices">
              <p><LocalizedUiText id="ui.selected"/> {choices.length}<LocalizedUiText id="ui.operations-only-svn-commits-and-original" englishLeadingSpace/></p>
              {choices.some(
                (c) => c.action === 'stage' || c.action === 'receive',
              ) && (
                <p><LocalizedUiText id="ui.import"/>{' '}
                  {choices.filter((c) => c.action === 'receive').length}<LocalizedUiText id="ui.items-add-to-commit-candidates" englishLeadingSpace/>{' '}
                  {choices.filter((c) => c.action === 'stage').length}<LocalizedUiText id="ui.items-exclusion-rules" englishLeadingSpace/> {binding?.ignore?.length ?? 0}<LocalizedUiText id="ui.items-applied" englishLeadingSpace/></p>
              )}
              {choices.some((c) => requiresWrite(c.action)) && (
                <p><LocalizedUiText id="ui.required-parent-folders-are-created-before"/></p>
              )}
              {choices.some((c) => c.action === 'copy') && (
                <p><LocalizedUiText id="ui.keep-the-existing-file-and-switch"/></p>
              )}
              {choices.map((c) => (
                <div key={c.path}>
                  <span>
                    {c.action === 'restore'
                      ? backups.find((b) => b.id === c.path)?.path
                      : c.path}
                    {rows.find((r) => r.path === c.path)?.pairedPath && (
                      <small>
                        SVN · {rows.find((r) => r.path === c.path)?.pairedPath}
                      </small>
                    )}
                  </span>
                  <strong>{labels[c.action]}</strong>
                </div>
              ))}
              {snapshot !== result?.snapshot && (
                <p role="alert"><LocalizedUiText id="ui.comparison-results-changed-select-again"/></p>
              )}
            </div>
          ) : step === 'done' ? (
            <div className="sync-choices" aria-live="polite">
              {sync.active && sync.task ? (
                <>
                  <GoogleProgress task={sync.task} offline={sync.offline} />
                  <p><LocalizedUiText id="ui.sync-continues-if-you-close-this"/></p>
                </>
              ) : (
                <p><LocalizedUiText id="ui.done"/> {outcomes.filter((r) => r.ok).length}<LocalizedUiText id="ui.items-review-needed" englishLeadingSpace/>{' '}
                  {taskChoices.length - outcomes.filter((r) => r.ok).length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></p>
              )}
              {sync.task?.error && <p role="alert">{sync.task.error}</p>}
              {taskChoices.map((c, index) => {
                const r = outcomes.find((v) => c.path === v.path);
                return (
                  <div key={c.path}>
                    <span>
                      {c.action === 'restore'
                        ? (backups.find((b) => b.id === c.path)?.path ??
                          localizedUi("ui.restored-copy"))
                        : c.path}
                      <small>{labels[c.action]}</small>
                    </span>
                    <strong>
                      {r?.ok
                        ? (r.name ?? localizedUi("ui.done"))
                        : (r?.message ??
                          (sync.active
                            ? index === sync.task?.index
                              ? localizedUi("ui.processing")
                              : localizedUi("ui.waiting")
                            : localizedUi("ui.compare-again-required")))}
                    </strong>
                  </div>
                );
              })}
            </div>
          ) : (
            <>
              <div className="svn-tabs" role="group" aria-label={localizedUi("ui.comparison-results")}>
                {categories.map((tone) => {
                  const Icon = icons[tone];
                  return (
                    <button
                      key={tone}
                      data-tone={tone}
                      aria-pressed={tab === tone}
                      onClick={() => setTab(tone)}
                    >
                      <Icon size={15} />
                      {names[tone]} <b>{counts(tone)}</b>
                    </button>
                  );
                })}
              </div>
              <div className="svn-options">
                <SearchInput
                  className="plain-search-input"
                  aria-label={localizedUi("ui.search-comparison-paths")}
                  placeholder={localizedUi("ui.search-filename-or-path")}
                  value={q}
                  onChange={(e) => search(e.target.value)}
                />
                <button onClick={() => exclusions()}><LocalizedUiText id="ui.exclusion-list"/> {binding?.ignore?.length ?? 0}
                </button>
                <small>
                  {rootLink ? localizedUi("ui.total") : localizedUi("ui.current-folder")} {rows.length}<LocalizedUiText id="ui.items-includes-descendants-hidden-excluded" englishLeadingSpace/></small>
              </div>
              {tab === 'check' && visibleChecks.length > 0 && (
                <div
                  className="sync-advice-groups"
                  role="group"
                  aria-label={localizedUi("ui.view-by-recommended-action")}
                >
                  {(Object.keys(groups) as AdviceGroup[]).map((k) => {
                    const count =
                      k === 'all'
                        ? visibleChecks.length
                        : visibleChecks.filter((r) => adviceGroup(r) === k)
                            .length;
                    return count > 0 ? (
                      <button
                        key={k}
                        type="button"
                        aria-pressed={group === k}
                        onClick={() => setGroup(k)}
                      >
                        {groups[k]} {count}
                      </button>
                    ) : null;
                  })}
                </div>
              )}
              <div
                className="svn-scroll"
                data-receive={tab === 'receive' || undefined}
                data-advice={tab === 'check' || undefined}
              >
                <table aria-label={localizedUi("ui.compare-google-drive-and-svn")}>
                  <thead>
                    <tr>
                      <th>
                        {tab === 'receive' && receivable.length > 0 ? (
                          <input
                            aria-label={localizedUi("ui.import-all-displayed-new-items")}
                            type="checkbox"
                            checked={allPicked}
                            ref={(el) => {
                              if (el)
                                el.indeterminate =
                                  !allPicked &&
                                  receivable.some((r) => picked(r.path));
                            }}
                            disabled={!result?.writable}
                            onChange={(e) => selectReceives(e.target.checked)}
                          />
                        ) : (
                          localizedUi("ui.type")
                        )}
                      </th>
                      <th><LocalizedUiText id="ui.relative-path"/></th>
                      <th>Google Drive</th>
                      <th>SVN</th>
                      <th>{tab === 'check' ? localizedUi("ui.recommended-action-and-evidence") : localizedUi("ui.status")}</th>
                      <th>{tab !== 'same' ? localizedUi("ui.action") : localizedUi("ui.exclude-from-sync")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((row) => {
                      const suggested = row.recommendation?.action;
                      const selected =
                        choices.find((c) => c.path === row.path)?.action ?? '';
                      return (
                        <tr
                          key={row.path}
                          data-picked={!!selected || undefined}
                        >
                          <td>
                            {tab === 'receive' &&
                              row.actions?.includes('receive') && (
                                <input
                                  type="checkbox"
                                  aria-label={row.path + localizedUi("ui.import-2")}
                                  disabled={!result?.writable}
                                  checked={selected === 'receive'}
                                  onChange={(e) =>
                                    choose(
                                      row.path,
                                      e.target.checked ? 'receive' : '',
                                    )
                                  }
                                />
                              )}
                            <span className="sync-item-icon">
                              {row.folder ? (
                                <DriveFolderIcon size={28} />
                              ) : (
                                <DocumentIcon name={row.path} />
                              )}
                            </span>
                          </td>
                          <td>
                            {row.pairedPath ? (
                              <>
                                <div>Google Drive · {row.path}</div>
                                <small>SVN · {row.pairedPath}</small>
                              </>
                            ) : (
                              row.path
                            )}
                            {row.physical && (
                              <small>Drive · {row.physical}</small>
                            )}
                          </td>
                          <td>{fileSize(row.driveSize)}</td>
                          <td>
                            {fileSize(
                              row.pairedPath
                                ? (pairs.get(row.pairedPath)?.svnSize ?? null)
                                : row.svnSize,
                            )}
                          </td>
                          <td>
                            {row.recommendation && (
                              <div className="sync-recommendation">
                                <strong>{row.recommendation.title}</strong>
                                <small>{row.recommendation.reason}</small>
                              </div>
                            )}
                            <span className="svn-kind" data-tone={row.status}>
                              {row.reason}
                            </span>
                          </td>
                          <td>
                            {tab !== 'same' && (
                              <>
                                {suggested === 'copy' &&
                                row.actions?.includes('copy') ? (
                                  <button
                                    type="button"
                                    className="select-advice"
                                    onClick={() => {
                                      if (!result?.writable) {
                                        setStep('authorize');
                                        return;
                                      }
                                      setChoices((old) => [
                                        ...old.filter(
                                          (c) => c.path !== row.path,
                                        ),
                                        { path: row.path, action: 'copy' },
                                      ]);
                                      setStep('confirm');
                                    }}
                                  >
                                    {result?.writable
                                      ? localizedUi("ui.apply-recommendation-import-as-new-file")
                                      : localizedUi("ui.connect-write-access-to-import")}
                                  </button>
                                ) : (
                                  suggested &&
                                  row.actions?.includes(suggested) &&
                                  (!requiresWrite(suggested) ||
                                    result?.writable) && (
                                    <button
                                      className="select-advice"
                                      type="button"
                                      aria-pressed={selected === suggested}
                                      onClick={() =>
                                        choose(
                                          row.path,
                                          selected === suggested
                                            ? ''
                                            : suggested,
                                        )
                                      }
                                    >
                                      {selected === suggested
                                        ? localizedUi("ui.recommendation-selected")
                                        : localizedUi("ui.select-recommendation")}
                                    </button>
                                  )
                                )}
                                {row.actions?.length === 1 &&
                                row.actions[0] === 'receive' ? (
                                  <button
                                    type="button"
                                    className="select-advice"
                                    aria-pressed={selected === 'receive'}
                                    onClick={() =>
                                      result?.writable
                                        ? choose(
                                            row.path,
                                            selected ? '' : 'receive',
                                          )
                                        : setStep('authorize')
                                    }
                                  >
                                    {!result?.writable
                                      ? localizedUi("ui.connect-write-access")
                                      : selected
                                        ? localizedUi("ui.import-selected")
                                        : localizedUi("ui.select-import")}
                                  </button>
                                ) : row.actions?.length ? (
                                  <Dropdown
                                    aria-label={row.path + localizedUi("ui.action-2")}
                                    value={selected}
                                    onChange={(e) =>
                                      choose(
                                        row.path,
                                        e.target.value as Action | '',
                                      )
                                    }
                                  >
                                    <option value=""><LocalizedUiText id="ui.deferred-2"/></option>
                                    {row.actions.map((a) => (
                                      <option
                                        key={a}
                                        value={a}
                                        disabled={
                                          requiresWrite(a) && !result?.writable
                                        }
                                      >
                                        {labels[a]}
                                        {a === row.recommendation?.action
                                          ? localizedUi("ui.recommended")
                                          : ''}
                                      </option>
                                    ))}
                                  </Dropdown>
                                ) : (
                                  <span><LocalizedUiText id="ui.deferred-2"/></span>
                                )}
                              </>
                            )}
                            {!/[\*\n]/.test(
                              row.path + (row.pairedPath ?? ''),
                            ) && (
                              <button
                                className="sync-exclude"
                                title={localizedUi("ui.add-to-exclusions")}
                                aria-label={row.path + localizedUi("ui.add-to-exclusions-2")}
                                onClick={() => exclusions(row)}
                              ><LocalizedUiText id="ui.exclude-from-sync"/></button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {!filtered.length && (
                  <p className="svn-empty"><LocalizedUiText id="ui.no-matching-items"/></p>
                )}
              </div>
              <p className="svn-hint">
                {(choices.length > 100 || bulk.length > 100) &&
                  localizedUi("ui.select-up-to-100-items-at-2")}
                {!result?.writable &&
                  localizedUi("ui.read-only-write-access-is-required")}
                {pairs.size > 0 &&
                  tab === 'check' &&
                  localizedUi("ui.grouped-1-of-0-paths-needing", counts('check'), pairs.size * 2, pairs.size)}
                {checkedAt && new Date(checkedAt).toLocaleString(language)} <LocalizedUiText id="ui.base-2"/>{' '}
                {tab === 'receive'
                  ? localizedUi("ui.import-only-selected-files-and-required")
                  : localizedUi("ui.unselected-items-are-deferred")}
              </p>
            </>
          )}
          {failure && (
            <p role="alert">
              {failure}{' '}
              {mode === 'link' && !repos && (
                <button onClick={() => retry((n) => n + 1)}><LocalizedUiText id="ui.try-again"/></button>
              )}
            </p>
          )}
          <footer>
            {mode === 'review' && step === 'choose' && (
              <>
                <div className="sync-tools">
                  {bulk.length > 0 &&
                    !choices.length &&
                    tab !== 'check' &&
                    tab !== 'same' && (
                      <button
                        type="button"
                        disabled={
                          model.updating || !!q.trim() || bulk.length > 100
                        }
                        onClick={() => {
                          setChoices(bulk);
                          setStep('confirm');
                        }}
                      >
                        {tab === 'receive'
                          ? localizedUi("ui.import-all-new-items")
                          : localizedUi("ui.select-all-new-commit-candidates")}{' '}
                        {bulk.length}
                      </button>
                    )}
                  {choices.length > 0 && (
                    <button onClick={() => setChoices([])}><LocalizedUiText id="ui.clear-selection"/></button>
                  )}
                  {!result?.writable && (
                    <button onClick={() => setStep('authorize')}><LocalizedUiText id="ui.connect-write-access"/></button>
                  )}
                  {rootLink && (
                    <button
                      onClick={() => {
                        if (choices.length) {
                          setStep('commit');
                        } else setStep('staged');
                      }}
                    >
                      {staged.length
                        ? localizedUi("ui.commit-candidates") + staged.length
                        : localizedUi("ui.svn-commits-and-history")}
                    </button>
                  )}
                  {backups.length > 0 && (
                    <button
                      disabled={!!choices.length}
                      onClick={() => setStep('backups')}
                    ><LocalizedUiText id="ui.backup"/> {backups.length}
                    </button>
                  )}
                </div>
                <button
                  className="svn-primary"
                  disabled={
                    commit.active ||
                    !choices.length ||
                    choices.length > 100 ||
                    model.updating
                  }
                  onClick={() => setStep('confirm')}
                >
                  {receiveOnly ? localizedUi("ui.import-selected-items") : localizedUi("ui.review-selection")}{' '}
                  {choices.length}
                </button>
              </>
            )}
            {mode === 'review' &&
              (!['choose', 'done', 'commit'].includes(step) ||
                (step === 'commit' && !!choices.length)) && (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      choices.some(
                        (c) => c.action === 'restore' || c.action === 'unstage',
                      )
                    )
                      setChoices([]);
                    setStep('choose');
                    fail('');
                  }}
                ><LocalizedUiText id="ui.previous"/></button>
              )}
            {mode === 'review' && step === 'confirm' && (
              <button
                className="svn-primary"
                disabled={
                  busy || model.updating || snapshot !== result?.snapshot
                }
                onClick={() => void apply()}
              >
                {busy ? localizedUi("ui.processing-2") : localizedUi("ui.run-selected-actions")}
              </button>
            )}
            {mode === 'review' && step === 'authorize' && (
              <button
                className="svn-primary"
                disabled={busy}
                onClick={() => void authorize()}
              ><LocalizedUiText id="ui.allow-in-google"/></button>
            )}
            <button onClick={close} disabled={busy}>
              {mode === 'review'
                ? step === 'done' && sync.active
                  ? localizedUi("ui.continue-in-background")
                  : localizedUi("ui.close")
                : localizedUi("ui.cancel")}
            </button>
            {mode !== 'review' && (
              <button
                className="svn-primary"
                disabled={
                  busy || (mode === 'link' && (!repo || directory === null))
                }
                onClick={() => void save()}
              >
                {busy
                  ? localizedUi("ui.processing-2")
                  : mode === 'link'
                    ? localizedUi("ui.connect-and-compare")
                    : mode === 'ignore'
                      ? localizedUi("ui.save-and-compare-again")
                      : localizedUi("ui.disconnect")}
              </button>
            )}
          </footer>
        </dialog>
      )}
    </>
  );
}
