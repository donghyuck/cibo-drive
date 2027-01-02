import {SvnFileUpdate} from './svn-file-update';
import {UiText as LocalizedUiText} from '../../shared/i18n/drive-language';
import type {GoogleTask} from './google-sync-task';
import {useEffect,useRef,useState} from 'react';
import {ArrowDown,ArrowUp,AlertTriangle,Check} from 'lucide-react';
import {api} from '../../shared/api/drive-api';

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
export type Repo = { id: string; address: string; username: string };
export const categories = ['receive', 'send', 'check', 'same'] as const;
export type Tone = (typeof categories)[number];
export const labels = {
  receive: '가져오기',
  replace: '백업 후 덮어쓰기',
  copy: '새 파일로 가져오기',
  stage: '커밋 후보에 추가',
  drivePath: 'Drive 경로 유지 · SVN 이동 후보',
  svnPath: 'SVN 경로로 Drive 이동',
  unstage: '후보에서 제외',
  restore: '복구본 만들기',
};
export type Action = keyof typeof labels;
export const groups = {
  all: '전체 작업',
  svnPath: 'SVN 경로 기준',
  drivePath: 'Drive 경로 기준',
  copy: '새 파일로 받기',
  stage: '커밋 후보',
  hold: '직접 확인',
};
export type AdviceGroup = keyof typeof groups;
export type Choice = { path: string; action: Action };
export type Outcome = Choice & { ok: boolean; message?: string; name?: string };
export type Row = {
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
export type Result = {
  rows: Row[];
  checkedAt: string;
  snapshot: string;
  writable: boolean;
  staged: { path: string; target: string; from?: string; stale: boolean }[];
  backups: { path: string; id: string; at: string }[];
};
export const icons = {
  receive: ArrowDown,
  send: ArrowUp,
  check: AlertTriangle,
  same: Check,
};
export const names = {
  receive: '받을 변경',
  send: '보낼 변경',
  check: '확인 필요',
  same: '동일',
};
export type Target = {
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
