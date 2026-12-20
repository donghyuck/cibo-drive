import { CommitPanel, useGoogleCommit } from './google-commit';
import {
  GoogleProgress,
  GoogleTaskNotice,
  useGoogleTask,
  type GoogleTask,
} from './google-sync-task';
import { DocumentIcon } from './document-art';
import { DriveFolderIcon } from './drive-folder-icon';
import { GoogleReviewSwitch, GoogleCommitAccess } from './google-review-access';
import { useAnchoredPopover } from './anchored-popover';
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
import { api, post } from './drive-api';
import { SvnDirectoryPicker } from './svn-directory-picker';
import { fileSize } from './file-table';
import { useDriveLocale } from './drive-language';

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
        <ArrowUp size={14} />
        커밋
      </button>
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
          aria-label="닫기"
          onClick={close}
        >
          <X size={16} />
        </button>
      </header>
      <section>
        {notice.items.map((row) => (
          <article key={row.path}>
            {row.path !== notice.name && <small>{row.path}</small>}
            {row.pairedPath && <small>연관 경로 · {row.pairedPath}</small>}
            <strong>{row.reason}</strong>
            {row.recommendation && (
              <>
                <b>권장 작업 · {row.recommendation.title}</b>
                <p>{row.recommendation.reason}</p>
              </>
            )}
          </article>
        ))}
      </section>
      <footer>
        <button type="button" onClick={close}>
          확인
        </button>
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
  const { label } = useDriveLocale();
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
          aria-label="SVN 변경 상태"
        >
          <div className="svn-origin">
            <GitBranch size={16} />
            <strong>SVN</strong>
            {checkedAt && !sync.active && (
              <time
                dateTime={checkedAt}
                title={new Date(checkedAt).toLocaleString('ko-KR')}
              >
                {model.updating
                  ? '갱신 중'
                  : new Date(checkedAt).toLocaleTimeString('ko-KR') + ' 기준'}
              </time>
            )}
            <span title={binding.address + ' / ' + binding.path}>
              {connection}
            </span>
          </div>
          {sync.active && sync.task ? (
            <>
              <GoogleProgress task={sync.task} offline={sync.offline} />
              <button className="svn-primary" type="button" onClick={showTask}>
                진행 상황
              </button>
            </>
          ) : (
            <>
              <div className="svn-totals" aria-live="polite">
                {loading ? (
                  <span className="svn-loading">변경 확인 중…</span>
                ) : error ? (
                  <span data-tone="check">비교 미완료</span>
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
                  aria-label="SVN 다시 비교"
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
                >
                  동기화
                </button>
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
                  {commit.active ? '커밋 진행 상황' : 'SVN 커밋'}
                </button>
                <button type="button" onClick={() => exclusions()}>
                  동기화 제외 {binding.ignore?.length ?? 0}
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
                      <button type="button" onClick={() => exclusions()}>
                        동기화 제외 목록
                      </button>
                      <button type="button" disabled={commit.active||sync.active}
                        onClick={()=>{menu.close();setEditAccess(true)}}>
                        SVN 커밋 권한
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          menu.close();
                          show('remove');
                        }}
                      >
                        SVN 연결 해제
                      </button>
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
            <small>
              현재 폴더와 하위 항목 기준 · 상위 폴더 ‘{binding.folderName}’ 제외
              규칙 {binding.ignore?.length ?? 0}개 상속
            </small>
          )}
          {error && <small role="alert">{error}</small>}
        </section>
      ) : (
        <div className="google-svn-start">
          <button
            type="button"
            title="SVN 연결"
            aria-label="SVN 연결"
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
                  ? 'SVN 연결'
                  : mode === 'ignore'
                    ? '동기화 제외 목록'
                    : mode === 'remove'
                      ? 'SVN 연결 해제'
                      : {
                          choose: 'SVN 동기화',
                          confirm: '선택 작업 확인',
                          backups: 'Google Drive 백업',
                          staged: 'SVN 커밋 후보',
                          commit: fileIds ? '파일 SVN 커밋' : 'SVN 커밋',
                          authorize: 'Google Drive 쓰기 권한',
                          done: sync.active ? '동기화 진행 상황' : '작업 결과',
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
              aria-label="닫기"
              disabled={busy}
              onClick={close}
            >
              <X size={17} />
            </button>
          </header>
          {mode === 'link' ? (
            <>
              <label>
                리포지토리
                <select
                  aria-label="SVN 리포지토리"
                  disabled={busy || !repos?.length}
                  value={repo?.id ?? ''}
                  onChange={(e) => {
                    setRepo(repos?.find((r) => r.id === e.target.value));
                    select(null);
                    fail('');
                  }}
                >
                  <option value="">
                    {!repos ? '연결 목록 확인 중…' : '리포지토리 선택'}
                  </option>
                  {repos?.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.address} · {r.username || '익명'}
                    </option>
                  ))}
                </select>
              </label>
              <div className="repository-picker">
                <strong>SVN 폴더</strong>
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
                      ? '플러그인에서 SVN 계정을 먼저 연결하세요.'
                      : '등록된 리포지토리를 선택하면 폴더가 표시됩니다.'}
                  </p>
                )}
              </div>
              <div
                className="svn-selection"
                aria-live="polite"
                aria-atomic="true"
              >
                <strong>선택 경로</strong>
                <span>
                  {repo && directory !== null
                    ? [repoName(repo.address), directory]
                        .filter(Boolean)
                        .join('/')
                    : '연결할 SVN 폴더를 선택하세요.'}
                </span>
              </div>
              <p className="svn-hint">
                숨김 항목을 제외한 하위 폴더와 파일을 비교합니다. 원본은
                변경되지 않습니다.
              </p>
            </>
          ) : mode === 'ignore' ? (
            <div className="sync-ignore">
              <p>
                연결 폴더 ‘{binding?.folderName ?? name}’와 모든 하위 폴더의
                변경 목록, 에이전트 검토, 동기화에서 제외합니다. 기존 커밋
                후보에서도 빠지며 원본은 유지됩니다.
              </p>
              <label htmlFor="sync-exclusions">
                제외 규칙 · 한 줄에 하나씩
              </label>
              <textarea
                id="sync-exclusions"
                spellCheck={false}
                value={rules}
                onChange={(e) => setRules(e.target.value)}
                placeholder={'임시작업/\n*.tmp\n/03. 보고/초안.docx'}
              />
              <small>
                예를 들어 임시작업/ 규칙은 모든 하위 경로의 임시작업 폴더를,
                *.tmp 규칙은 해당 확장자의 파일을 제외합니다. /로 시작하면 연결
                폴더 기준입니다. 규칙을 지우고 저장하면 다시 비교합니다.
              </small>
            </div>
          ) : mode === 'remove' ? (
            <p>
              이 폴더의 SVN 연결과 비교 기준만 삭제합니다. 양쪽 파일과 계정은
              유지됩니다.
            </p>
          ) : step === 'authorize' ? (
            <div className="sync-choices">
              <p>
                기존과 같은 Google 계정을 선택하세요. 기존 파일의 수정과 이동을
                위해 Google Drive 전체 쓰기 권한을 요청합니다. 연결 폴더와
                에이전트 검토 설정은 유지됩니다.
              </p>
              <p>
                권한을 허용해도 작업은 자동 실행되지 않습니다. 돌아온 뒤 다시
                비교하고 선택하세요.
              </p>
            </div>
          ) : step === 'staged' || step === 'commit' ? (
            <div className="sync-choices">
              {step === 'commit' && !fileIds && !rootLink && (
                <p>
                  연결한 상위 폴더 ‘{binding?.folderName}’ 전체를 검토합니다.
                  선택한 항목만 커밋합니다.
                </p>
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
                <p>
                  저장한 후보 · 후보에서만 빼거나 이후 동기화에서도 제외할 수
                  있습니다.
                </p>
              )}
              {step === 'staged' &&
                staged.map((c) => (
                  <div key={c.path}>
                    <span>
                      {c.from ? c.from + ' → ' : ''}
                      {c.target}
                      {c.stale && ' · 재검토 필요'}
                    </span>
                    <button
                      onClick={() => {
                        setChoices([{ path: c.path, action: 'unstage' }]);
                        setStep('confirm');
                      }}
                    >
                      후보에서 제외
                    </button>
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
                      >
                        동기화 제외
                      </button>
                    )}
                  </div>
                ))}
            </div>
          ) : step === 'backups' ? (
            <div className="sync-choices">
              <p>기존 파일을 유지하고 원래 위치에 별도 복구본을 만듭니다.</p>
              {backups.map((b) => (
                <div key={b.id}>
                  <span>
                    {b.path}
                    <small>{new Date(b.at).toLocaleString('ko-KR')}</small>
                  </span>
                  <button
                    disabled={!result?.writable}
                    onClick={() => {
                      setChoices([{ path: b.id, action: 'restore' }]);
                      setStep('confirm');
                    }}
                  >
                    복구본 만들기
                  </button>
                </div>
              ))}
            </div>
          ) : step === 'confirm' ? (
            <div className="sync-choices">
              <p>
                선택한 {choices.length}개 작업만 처리합니다. SVN 커밋과 원본
                삭제는 실행하지 않습니다.
              </p>
              {choices.some(
                (c) => c.action === 'stage' || c.action === 'receive',
              ) && (
                <p>
                  가져오기{' '}
                  {choices.filter((c) => c.action === 'receive').length}개 ·
                  커밋 후보 등록{' '}
                  {choices.filter((c) => c.action === 'stage').length}개 · 제외
                  규칙 {binding?.ignore?.length ?? 0}개 적용
                </p>
              )}
              {choices.some((c) => requiresWrite(c.action)) && (
                <p>
                  필요한 상위 폴더도 생성됩니다. 덮어쓰기와 이동 전에는 내 드라이브의 비공개 백업 폴더에 사본을 보관합니다.
                </p>
              )}
              {choices.some((c) => c.action === 'copy') && (
                <p>기존 파일을 보존하고 새 파일로 SVN 연결을 전환합니다.</p>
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
                <p role="alert">비교 결과가 변경됐습니다. 다시 선택하세요.</p>
              )}
            </div>
          ) : step === 'done' ? (
            <div className="sync-choices" aria-live="polite">
              {sync.active && sync.task ? (
                <>
                  <GoogleProgress task={sync.task} offline={sync.offline} />
                  <p>
                    창을 닫아도 동기화는 계속됩니다. 상단 SVN 상태 표시줄에서
                    진행 상황을 확인하세요.
                  </p>
                </>
              ) : (
                <p>
                  완료 {outcomes.filter((r) => r.ok).length}개 · 확인 필요{' '}
                  {taskChoices.length - outcomes.filter((r) => r.ok).length}개
                </p>
              )}
              {sync.task?.error && <p role="alert">{sync.task.error}</p>}
              {taskChoices.map((c, index) => {
                const r = outcomes.find((v) => c.path === v.path);
                return (
                  <div key={c.path}>
                    <span>
                      {c.action === 'restore'
                        ? (backups.find((b) => b.id === c.path)?.path ??
                          '복구본')
                        : c.path}
                      <small>{labels[c.action]}</small>
                    </span>
                    <strong>
                      {r?.ok
                        ? (r.name ?? '완료')
                        : (r?.message ??
                          (sync.active
                            ? index === sync.task?.index
                              ? '처리 중'
                              : '대기 중'
                            : '다시 비교 필요'))}
                    </strong>
                  </div>
                );
              })}
            </div>
          ) : (
            <>
              <div className="svn-tabs" role="group" aria-label="비교 결과">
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
                <input
                  type="search"
                  className="plain-search-input"
                  aria-label="비교 경로 검색"
                  placeholder="파일명 또는 경로 검색"
                  value={q}
                  onChange={(e) => search(e.target.value)}
                />
                <button onClick={() => exclusions()}>
                  제외 목록 {binding?.ignore?.length ?? 0}
                </button>
                <small>
                  {rootLink ? '전체' : '현재 폴더'} {rows.length}개 · 하위 포함
                  · 숨김 제외
                </small>
              </div>
              {tab === 'check' && visibleChecks.length > 0 && (
                <div
                  className="sync-advice-groups"
                  role="group"
                  aria-label="권장 작업별 보기"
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
                <table aria-label="Google Drive와 SVN 비교">
                  <thead>
                    <tr>
                      <th>
                        {tab === 'receive' && receivable.length > 0 ? (
                          <input
                            aria-label="표시된 신규 항목 모두 받기"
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
                          '유형'
                        )}
                      </th>
                      <th>상대 경로</th>
                      <th>Google Drive</th>
                      <th>SVN</th>
                      <th>{tab === 'check' ? '권장 작업과 근거' : '상태'}</th>
                      <th>{tab !== 'same' ? '처리 방법' : '동기화 제외'}</th>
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
                                  aria-label={row.path + ' 받기'}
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
                                      ? '권장안 적용 · 새 파일로 받기'
                                      : '쓰기 권한 연결 후 받기'}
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
                                        ? '권장안 선택됨'
                                        : '권장안 선택'}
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
                                      ? '쓰기 권한 연결'
                                      : selected
                                        ? '받기 선택됨'
                                        : '받기 선택'}
                                  </button>
                                ) : row.actions?.length ? (
                                  <select
                                    aria-label={row.path + ' 처리 방법'}
                                    value={selected}
                                    onChange={(e) =>
                                      choose(
                                        row.path,
                                        e.target.value as Action | '',
                                      )
                                    }
                                  >
                                    <option value="">보류</option>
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
                                          ? ' (권장)'
                                          : ''}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <span>보류</span>
                                )}
                              </>
                            )}
                            {!/[\*\n]/.test(
                              row.path + (row.pairedPath ?? ''),
                            ) && (
                              <button
                                className="sync-exclude"
                                title="제외 목록에 추가"
                                aria-label={row.path + ' 제외 목록에 추가'}
                                onClick={() => exclusions(row)}
                              >
                                동기화 제외
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {!filtered.length && (
                  <p className="svn-empty">해당 항목이 없습니다.</p>
                )}
              </div>
              <p className="svn-hint">
                {(choices.length > 100 || bulk.length > 100) &&
                  '한 번에 최대 100개까지 선택하세요. '}
                {!result?.writable &&
                  '읽기 전용 · 가져오기와 이동에는 쓰기 권한이 필요합니다. '}
                {pairs.size > 0 &&
                  tab === 'check' &&
                  `확인 필요 ${counts('check')}개 경로 중 ${pairs.size * 2}개는 이동·이름 변경 후보 ${pairs.size}쌍으로 묶었습니다. `}
                {checkedAt && new Date(checkedAt).toLocaleString('ko-KR')} 기준
                ·{' '}
                {tab === 'receive'
                  ? '선택한 파일과 필요한 상위 폴더만 가져옵니다. 폴더 선택 시 폴더만 생성됩니다.'
                  : '선택하지 않은 항목은 보류됩니다.'}
              </p>
            </>
          )}
          {failure && (
            <p role="alert">
              {failure}{' '}
              {mode === 'link' && !repos && (
                <button onClick={() => retry((n) => n + 1)}>다시 시도</button>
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
                          ? '신규 항목 모두 받기'
                          : '신규 커밋 후보 모두 선택'}{' '}
                        {bulk.length}
                      </button>
                    )}
                  {choices.length > 0 && (
                    <button onClick={() => setChoices([])}>선택 해제</button>
                  )}
                  {!result?.writable && (
                    <button onClick={() => setStep('authorize')}>
                      쓰기 권한 연결
                    </button>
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
                        ? '커밋 후보 ' + staged.length
                        : 'SVN 커밋·이력'}
                    </button>
                  )}
                  {backups.length > 0 && (
                    <button
                      disabled={!!choices.length}
                      onClick={() => setStep('backups')}
                    >
                      백업 {backups.length}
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
                  {receiveOnly ? '선택한 항목 받기' : '선택 검토'}{' '}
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
                >
                  이전
                </button>
              )}
            {mode === 'review' && step === 'confirm' && (
              <button
                className="svn-primary"
                disabled={
                  busy || model.updating || snapshot !== result?.snapshot
                }
                onClick={() => void apply()}
              >
                {busy ? '처리 중…' : '선택 작업 실행'}
              </button>
            )}
            {mode === 'review' && step === 'authorize' && (
              <button
                className="svn-primary"
                disabled={busy}
                onClick={() => void authorize()}
              >
                Google에서 허용
              </button>
            )}
            <button onClick={close} disabled={busy}>
              {mode === 'review'
                ? step === 'done' && sync.active
                  ? '백그라운드에서 계속'
                  : '닫기'
                : '취소'}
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
                  ? '처리 중…'
                  : mode === 'link'
                    ? '연결하고 비교'
                    : mode === 'ignore'
                      ? '저장 후 다시 비교'
                      : '연결 해제'}
              </button>
            )}
          </footer>
        </dialog>
      )}
    </>
  );
}
