import {
  createContext,
  useContext,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Tags,
  Ellipsis,
  Plus,
  Pencil,
  Check,
  X,
  CornerDownRight,
  GitBranch,
  Search,
} from 'lucide-react';
import { useAnchoredPopover } from './anchored-popover';
import { api, currentTeam } from './drive-api';

const palette = {
  teal: '청록',
  blue: '파랑',
  violet: '보라',
  amber: '주황',
  rose: '분홍',
  green: '초록',
};
type Color = keyof typeof palette;
type Label = {
  id: string;
  name: string;
  color: Color;
  description: string;
  aliases: string[];
  inherit: boolean;
  revision: number;
  editable: boolean;
  direct: boolean;
  inherited: boolean;
  svn: boolean;
};
type View = {
  labels: Label[];
  canAssign: boolean;
  canCreate: boolean;
  svn: null | { folderId: string; directory: string };
};
type Target = {
  id: string;
  name: string;
  labelIds?: string[];
  available?: boolean;
  svnOnly?: unknown;
};
type Props = {
  current: Target;
  items: Target[];
  enabled: boolean;
  children: ReactNode;
  personal?: { provider: 'google' | 'onedrive' | 'mybox'; drive: string; root: string };
  revision: number;
};
const empty = {
  name: '',
  color: 'teal' as Color,
  aliases: '',
  description: '',
  inherit: true,
};

type LabelContextValue = {
  current: Target;
  canAssign: boolean;
  labels: (item: Target) => Label[];
  manage: (items: Target[]) => void;
  detach: (item: Target, label: Label) => Promise<void>;
};
const Context = createContext<LabelContextValue | null>(null);
export function DriveLabelScope({
  current,
  items,
  personal,
  enabled,
  revision,
  children,
}: Props) {
  const team = currentTeam();
  const ready =
    enabled && !!team && process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW !== 'true';
  const scope = personal ?? { provider: 'team' };
  const query = (item: string) =>
    new URLSearchParams({ ...scope, item }).toString();
  const key = team + '-' + query(current.id) + '-' + revision;
  const [folder, setFolder] = useState<{ key: string; view: View }>();
  const [choice, select] = useState<{ key: string; items: Target[] }>();
  const [changes, update] = useState<{
    key: string;
    direct: Map<string, string[]>;
  }>();
  const [refresh, reload] = useState(0);
  const data = folder?.key === key ? folder.view : undefined;
  const managed = choice?.key === key ? choice.items : undefined;
  const byId = new Map(items.map((i) => [i.id, i]));
  const url = 'labels?' + query(current.id);
  useEffect(() => {
    if (!ready) return;
    const c = new AbortController();
    api(url, { signal: c.signal })
      .then((view) => {
        if (!c.signal.aborted) setFolder({ key, view });
      })
      .catch(() => {
        if (!c.signal.aborted) setFolder(undefined);
      });
    return () => c.abort();
  }, [url, key, ready, refresh]);
  function direct(item: Target) {
    return (
      (changes?.key === key ? changes.direct.get(item.id) : undefined) ??
      byId.get(item.id)?.labelIds ??
      []
    );
  }
  function labels(item: Target) {
    if (!data || item.svnOnly || item.available === false) return [];
    if (current.id === item.id)
      return data.labels.filter((l) => l.direct || l.inherited);
    const assigned = new Set(direct(item));
    return data.labels
      .filter(
        (l) => assigned.has(l.id) || (l.inherit && (l.direct || l.inherited)),
      )
      .map((l) => ({
        ...l,
        direct: assigned.has(l.id),
        inherited: l.inherit && (l.direct || l.inherited),
      }));
  }
  function changed(updated?: View, added?: string[], targets = managed) {
    if (!targets) return;
    if (updated && targets[0].id === current.id)
      setFolder({ key, view: updated });
    else if (!updated && !added) reload((n) => n + 1);
    const next = new Map(changes?.key === key ? changes.direct : []);
    if (updated || added)
      for (const item of targets) {
        next.set(
          item.id,
          updated
            ? updated.labels.filter((l) => l.direct).map((l) => l.id)
            : [...new Set([...direct(item), ...added!])],
        );
      }
    update({ key, direct: next });
  }
  return (
    <Context.Provider
      value={
        ready
          ? {
              current,
              labels,
              canAssign: data?.canAssign ?? false,
              detach: async (item, label) => {
                const updated = await api(
                  'labels/assignment?' + query(item.id),
                  {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      id: label.id,
                      assigned: false,
                      revision: label.revision,
                    }),
                  },
                );
                changed(updated, undefined, [item]);
              },
              manage: (targets) => select({ key, items: targets }),
            }
          : null
      }
    >
      {children}
      {ready && managed && (
        <div className="workspace label-overlay">
          <LabelBar
            key={key + managed.map((t) => t.id).join(',')}
            targets={managed}
            query={query(managed.length === 1 ? managed[0].id : current.id)}
            personal={!!personal}
            changed={changed}
            close={() => select(undefined)}
            direct={direct}
          />
        </div>
      )}
    </Context.Provider>
  );
}
export function LabelButton({
  items,
  menu = false,
  close,
}: {
  items?: Target[];
  menu?: boolean;
  close?: () => void;
}) {
  const c = useContext(Context);
  if (!c) return null;
  const targets = items ?? [c.current];
  if (
    !targets.length ||
    targets.some((t) => t.svnOnly || t.available === false)
  )
    return null;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={() => {
        close?.();
        c.manage(targets);
      }}
    >
      <Tags size={15} />
      {menu ? '라벨 관리' : '라벨'}
    </button>
  );
}
export function FolderLabelMenu() {
  const c = useContext(Context),
    menu = useAnchoredPopover('end');
  if (!c) return null;
  return (
    <>
      <button
        type="button"
        ref={menu.trigger}
        popoverTarget={menu.id}
        aria-expanded={menu.open}
        aria-label="추가 작업"
        className="td-more-trigger"
      >
        <Ellipsis size={18} />
      </button>
      <div
        ref={menu.panel}
        id={menu.id}
        popover="auto"
        role="group"
        aria-label="추가 작업 메뉴"
        className="td-more-menu"
        onToggle={(e) => menu.setOpen(e.newState === 'open')}
      >
        <LabelButton menu close={menu.close} />
      </div>
    </>
  );
}
function Chip({ l }: { l: Label }) {
  return (
    <span
      className="drive-label-chip"
      data-hue={l.color}
      title={
        l.name +
        ' · ' +
        (l.direct ? '직접 지정' : '상위 폴더에서 상속') +
        (l.svn ? ' · SVN 공유' : '')
      }
    >
      <i />
      {l.name}
      {l.inherited && !l.direct && (
        <CornerDownRight size={12} aria-label="상속" />
      )}
      {l.svn && <GitBranch size={12} aria-label="SVN 공유" />}
    </span>
  );
}
export function LabelMarks({ item }: { item: Target }) {
  const labels = useContext(Context)?.labels(item);
  return labels?.length ? (
    <span className="drive-label-marks" aria-hidden="true">
      {labels.map((l) => (
        <Chip key={l.id} l={l} />
      ))}
    </span>
  ) : null;
}
export function CurrentLabels() {
  const c = useContext(Context);
  if (!c) return null;
  const active = c.labels(c.current);
  return active.length ? (
    <div className="drive-labels">
      {active.map((l) => (
        <button
          key={l.id}
          className="label-chip"
          onClick={() => c.manage([c.current])}
          type="button"
        >
          <Chip l={l} />
        </button>
      ))}
    </div>
  ) : null;
}
export function LabelDetails({ items }: { items?: Target[] }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const c = useContext(Context);
  if (!c) return null;
  const targets = items?.length ? items : [c.current];
  if (targets.some((t) => t.available === false || t.svnOnly)) return null;
  const labels = targets.length === 1 ? c.labels(targets[0]) : [];
  return (
    <div className="label-details">
      <LabelButton items={targets} menu />
      {labels.map((l) => (
        <div key={l.id}>
          <Chip l={l} />
          <small>{l.direct ? '직접 지정' : '상위 폴더 상속'}</small>
          {l.direct && c.canAssign && (
            <button
              type="button"
              disabled={pending}
              aria-label={l.name + ' 직접 지정 해제'}
              onClick={async () => {
                setPending(true);
                setError('');
                try {
                  await c.detach(targets[0], l);
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setPending(false);
                }
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>
      ))}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
function LabelBar({
  targets,
  query,
  personal,
  close,
  changed,
  direct,
}: {
  targets: Target[];
  query: string;
  personal: boolean;
  close: () => void;
  changed: (view?: View, added?: string[]) => void;
  direct: (item: Target) => string[];
}) {
  const bulk = targets.length > 1;
  const name = bulk ? targets.length + '개 항목' : targets[0].name;
  const [picked, pick] = useState<string[]>([]);
  const [data, set] = useState<View>();
  const [error, fail] = useState('');
  const [filter, search] = useState('');
  const [editing, edit] = useState<Label | null>();
  const [draft, fill] = useState(empty);
  const [busy, wait] = useState(false);
  const [deleting, remove] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const endpoint = 'labels?' + query;
  async function load(signal?: AbortSignal) {
    const v = ++generation.current;
    try {
      const result = await api(endpoint, { signal });
      if (v === generation.current && !signal?.aborted) {
        set(result);
        fail('');
      }
    } catch (e) {
      if (v === generation.current && !signal?.aborted) {
        set(undefined);
        fail((e as Error).message);
      }
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [endpoint]);
  useEffect(() => {
    const panel = modal.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  async function applyBatch() {
    if (!data || busy) return;
    wait(true);
    fail('');
    try {
      const labels = data.labels
        .filter((l) => picked.includes(l.id))
        .map(({ id, revision }) => ({ id, revision }));
      await api('labels/batch?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: targets.map((t) => t.id), labels }),
      });
      changed(
        undefined,
        labels.map((l) => l.id),
      );
      close();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function begin(l: Label | null) {
    edit(l);
    remove(false);
    fail('');
    fill(
      l
        ? {
            name: l.name,
            aliases: l.aliases.join(', '),
            inherit: l.inherit,
            description: l.description,
            color: l.color,
          }
        : empty,
    );
  }
  async function save(path: string, method: string, body: object) {
    if (busy) return;
    wait(true);
    fail('');
    generation.current++;
    try {
      const updated = await api(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      changed(updated.labels ? updated : undefined);
      if (updated.labels) set(updated);
      else {
        edit(undefined);
        search('');
        remove(false);
        await load();
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const labels = data?.labels ?? [];

  const matches = labels.filter((l) =>
    [l.name, ...l.aliases, l.description].some((s) =>
      s.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
    ),
  );
  return (
    <section className="drive-labels" aria-label="항목 라벨">
      <dialog
        ref={modal}
        aria-labelledby="drive-label-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) close();
        }}
      >
        <header>
          <div>
            <h2 id="drive-label-title">
              {editing === undefined
                ? bulk
                  ? '라벨 일괄 지정'
                  : '라벨 관리'
                : editing
                  ? '공통 라벨 편집'
                  : '새 공통 라벨'}
            </h2>
            <small>{name}</small>
          </div>
          <button
            type="button"
            aria-label="라벨 관리 닫기"
            disabled={busy}
            onClick={close}
          >
            <X size={17} />
          </button>
        </header>
        {error && <p role="alert">{error}</p>}
        {!data ? (
          <p>
            {error ? (
              <button type="button" onClick={() => load()}>
                다시 시도
              </button>
            ) : (
              '라벨 확인 중…'
            )}
          </p>
        ) : editing === undefined ? (
          <>
            <div className="label-tools">
              <label>
                <Search size={16} />
                <input
                  aria-label="라벨 검색"
                  placeholder="이름 또는 별칭 검색"
                  value={filter}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              {data.canCreate && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => begin(null)}
                >
                  <Plus size={15} />새 라벨
                </button>
              )}
            </div>
            <p>
              {personal
                ? '라벨 이름과 설명은 팀에 공유됩니다. 개인 파일에 지정한 내역은 본인만 볼 수 있습니다.'
                : '상속된 라벨은 지정한 상위 폴더에서 변경할 수 있습니다.'}
            </p>
            {bulk && (
              <p>
                기존 라벨을 유지하고 선택한 라벨만 추가합니다. 이미 지정된
                항목은 중복되지 않습니다.
              </p>
            )}
            {bulk && targets.length > 100 && (
              <p role="alert">한 번에 최대 100개까지 선택하세요.</p>
            )}
            {!bulk && data.svn && (
              <div className="label-svn">
                <GitBranch size={15} />
                <span>
                  SVN · {data.svn.directory || '저장소 루트'}
                  <small>
                    연결 폴더 라벨 ·{' '}
                    {labels
                      .filter((l) => l.svn)
                      .map((l) => l.name)
                      .join(', ') || '없음'}
                  </small>
                </span>
              </div>
            )}
            <div className="label-list">
              {!matches.length && (
                <p>
                  {filter ? '검색 결과가 없습니다.' : '등록된 라벨이 없습니다.'}
                </p>
              )}
              {matches.map((l) => (
                <div key={l.id} data-hue={l.color}>
                  <button
                    type="button"
                    className="label-pick"
                    disabled={
                      !data.canAssign ||
                      busy ||
                      (!bulk && !l.direct && l.inherited)
                    }
                    aria-pressed={
                      bulk ? picked.includes(l.id) : l.direct || l.inherited
                    }
                    aria-label={
                      l.name +
                      ' 라벨 ' +
                      (bulk
                        ? '일괄 지정'
                        : l.direct
                          ? '해제'
                          : l.inherited
                            ? '상속'
                            : '지정')
                    }
                    onClick={() =>
                      bulk
                        ? pick((old) =>
                            old.includes(l.id)
                              ? old.filter((id) => id !== l.id)
                              : [...old, l.id],
                          )
                        : save('labels/assignment?' + query, 'PUT', {
                            id: l.id,
                            revision: l.revision,
                            assigned: !l.direct,
                          })
                    }
                  >
                    <i />
                    <span>
                      {l.name}
                      <small>
                        {bulk
                          ? targets.filter((t) => direct(t).includes(l.id))
                              .length + '개 직접 지정됨'
                          : [
                              l.direct ? '직접 지정' : '',
                              l.inherited ? '상위 폴더에서 상속' : '',
                              l.svn ? 'SVN 공유' : '',
                              ...l.aliases,
                              l.description,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                      </small>
                    </span>
                    {(bulk
                      ? picked.includes(l.id)
                      : l.direct || l.inherited) && <Check size={16} />}
                  </button>
                  {l.editable && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={l.name + ' 라벨 편집'}
                      onClick={() => begin(l)}
                    >
                      <Pencil size={15} />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <footer>
              {bulk ? (
                <>
                  <small>
                    {picked.length > 20
                      ? '최대 20개 라벨까지 선택하세요.'
                      : picked.length + '개 라벨 선택'}
                  </small>
                  <button
                    type="button"
                    className="primary"
                    disabled={
                      busy ||
                      !data.canAssign ||
                      !picked.length ||
                      picked.length > 20 ||
                      targets.length > 100
                    }
                    onClick={applyBatch}
                  >
                    {targets.length}개 항목에 적용
                  </button>
                </>
              ) : (
                <small>항목을 누르면 즉시 반영됩니다.</small>
              )}
              <button type="button" disabled={busy} onClick={close}>
                {bulk ? '취소' : '완료'}
              </button>
            </footer>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (deleting) return;
              void save(
                editing ? 'labels/' + editing.id : 'labels',
                editing ? 'PUT' : 'POST',
                {
                  revision: editing?.revision,
                  label: {
                    ...draft,
                    aliases: draft.aliases
                      .split(',')
                      .map((x) => x.trim())
                      .filter(Boolean),
                  },
                },
              );
            }}
          >
            <label>
              라벨 이름
              <input
                required
                maxLength={48}
                value={draft.name}
                placeholder="경기도교육청"
                onChange={(e) => fill({ ...draft, name: e.target.value })}
              />
            </label>
            <div className="label-palette" role="group" aria-label="라벨 색상">
              {(Object.keys(palette) as Color[]).map((c) => (
                <button
                  type="button"
                  key={c}
                  data-hue={c}
                  aria-label={palette[c]}
                  aria-pressed={draft.color === c}
                  onClick={() => fill({ ...draft, color: c })}
                >
                  <i />
                </button>
              ))}
            </div>
            <label>
              별칭
              <input
                value={draft.aliases}
                placeholder="GOE, 역량진단"
                onChange={(e) => fill({ ...draft, aliases: e.target.value })}
              />
            </label>
            <label>
              설명
              <input
                maxLength={240}
                value={draft.description}
                placeholder="팀에서 이 라벨을 사용하는 기준"
                onChange={(e) =>
                  fill({ ...draft, description: e.target.value })
                }
              />
            </label>
            <label className="label-inherit">
              <input
                type="checkbox"
                checked={draft.inherit}
                onChange={(e) => fill({ ...draft, inherit: e.target.checked })}
              />
              폴더에 지정하면 하위 항목에 상속
            </label>
            <p>
              현재 팀 전체에 적용되는 공통 라벨입니다. 파일 접근 권한은 변경되지
              않습니다.
            </p>
            {deleting && editing ? (
              <>
                <p role="alert">
                  ‘{editing.name}’ 라벨과 모든 지정 내역이 삭제됩니다. 원본
                  파일과 SVN 연결은 유지됩니다.
                </p>
                <footer>
                  <button type="button" onClick={() => remove(false)}>
                    취소
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      save('labels/' + editing.id, 'DELETE', {
                        revision: editing.revision,
                      })
                    }
                  >
                    라벨 삭제 확인
                  </button>
                </footer>
              </>
            ) : (
              <footer>
                {editing && (
                  <button
                    type="button"
                    onClick={() => remove(true)}
                    disabled={busy}
                  >
                    라벨 삭제
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    edit(undefined);
                    fail('');
                  }}
                >
                  취소
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={!draft.name.trim() || busy}
                >
                  {editing ? '변경 저장' : '라벨 만들기'}
                </button>
              </footer>
            )}
          </form>
        )}
      </dialog>
    </section>
  );
}
