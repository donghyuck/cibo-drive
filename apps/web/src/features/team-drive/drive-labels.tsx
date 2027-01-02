import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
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
import { useAnchoredPopover } from '../../shared/ui/anchored-popover';
import { api, currentTeam } from '../../shared/api/drive-api';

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
  const {t:localizedUi}=useUiLocale();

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
      {menu ? localizedUi("ui.manage-labels") : localizedUi("ui.label")}
    </button>
  );
}
export function FolderLabelMenu() {
  const {t:localizedUi}=useUiLocale();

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
        aria-label={localizedUi("ui.more-actions")}
        className="td-more-trigger"
      >
        <Ellipsis size={18} />
      </button>
      <div
        ref={menu.panel}
        id={menu.id}
        popover="auto"
        role="group"
        aria-label={localizedUi("ui.more-actions-menu")}
        className="td-more-menu"
        onToggle={(e) => menu.setOpen(e.newState === 'open')}
      >
        <LabelButton menu close={menu.close} />
      </div>
    </>
  );
}
function Chip({ l }: { l: Label }) {
  const {t:localizedUi}=useUiLocale();

  return (
    <span
      className="drive-label-chip"
      data-hue={l.color}
      title={
        l.name +
        ' · ' +
        (l.direct ? localizedUi("ui.direct-assignment") : localizedUi("ui.inherited-from-parent-folder")) +
        (l.svn ? localizedUi("ui.svn-share-2") : '')
      }
    >
      <i />
      {l.name}
      {l.inherited && !l.direct && (
        <CornerDownRight size={12} aria-label={localizedUi("ui.inherited")} />
      )}
      {l.svn && <GitBranch size={12} aria-label={localizedUi("ui.svn-share")} />}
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
  const {t:localizedUi}=useUiLocale();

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
          <small>{l.direct ? localizedUi("ui.direct-assignment") : localizedUi("ui.inherited-from-parent")}</small>
          {l.direct && c.canAssign && (
            <button
              type="button"
              disabled={pending}
              aria-label={l.name + localizedUi("ui.remove-direct-assignment")}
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
      {error && <small role="alert"><UiMessage text={error}/></small>}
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
  const {t:localizedUi}=useUiLocale();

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
    <section className="drive-labels" aria-label={localizedUi("ui.item-labels")}>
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
                  ? localizedUi("ui.assign-labels-in-bulk")
                  : localizedUi("ui.manage-labels")
                : editing
                  ? localizedUi("ui.edit-shared-label")
                  : localizedUi("ui.new-shared-label")}
            </h2>
            <small>{name}</small>
          </div>
          <button
            type="button"
            aria-label={localizedUi("ui.close-label-management")}
            disabled={busy}
            onClick={close}
          >
            <X size={17} />
          </button>
        </header>
        {error && <p role="alert"><UiMessage text={error}/></p>}
        {!data ? (
          <p>
            {error ? (
              <button type="button" onClick={() => load()}><LocalizedUiText id="ui.try-again"/></button>
            ) : (
              localizedUi("ui.checking-labels")
            )}
          </p>
        ) : editing === undefined ? (
          <>
            <div className="label-tools">
              <label>
                <Search size={16} />
                <input
                  aria-label={localizedUi("ui.search-labels")}
                  placeholder={localizedUi("ui.search-names-or-aliases")}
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
                  <Plus size={15} /><LocalizedUiText id="ui.new-label"/></button>
              )}
            </div>
            <p>
              {personal
                ? localizedUi("ui.label-names-and-descriptions-are-shared")
                : localizedUi("ui.change-inherited-labels-on-the-parent")}
            </p>
            {bulk && (
              <p><LocalizedUiText id="ui.keep-existing-labels-and-add-only"/></p>
            )}
            {bulk && targets.length > 100 && (
              <p role="alert"><LocalizedUiText id="ui.select-up-to-100-items-at"/></p>
            )}
            {!bulk && data.svn && (
              <div className="label-svn">
                <GitBranch size={15} />
                <span>
                  SVN · {data.svn.directory || localizedUi("ui.storage-root")}
                  <small><LocalizedUiText id="ui.linked-folder-labels"/>{' '}
                    {labels
                      .filter((l) => l.svn)
                      .map((l) => l.name)
                      .join(', ') || localizedUi("ui.none")}
                  </small>
                </span>
              </div>
            )}
            <div className="label-list">
              {!matches.length && (
                <p>
                  {filter ? localizedUi("ui.no-search-results") : localizedUi("ui.no-registered-labels")}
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
                      localizedUi("ui.label-2") +
                      (bulk
                        ? localizedUi("ui.bulk-assign")
                        : l.direct
                          ? localizedUi("ui.remove")
                          : l.inherited
                            ? localizedUi("ui.inherited")
                            : localizedUi("ui.assign"))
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
                              .length + localizedUi("ui.directly-assigned")
                          : [
                              l.direct ? localizedUi("ui.direct-assignment") : '',
                              l.inherited ? localizedUi("ui.inherited-from-parent-folder") : '',
                              l.svn ? localizedUi("ui.svn-share") : '',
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
                      aria-label={l.name + localizedUi("ui.edit-label")}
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
                      ? localizedUi("ui.select-up-to-20-labels")
                      : picked.length + localizedUi("ui.labels-selected")}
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
                    {targets.length}<LocalizedUiText id="ui.items-affected" englishLeadingSpace/></button>
                </>
              ) : (
                <small><LocalizedUiText id="ui.select-an-item-to-apply-immediately"/></small>
              )}
              <button type="button" disabled={busy} onClick={close}>
                {bulk ? localizedUi("ui.cancel") : localizedUi("ui.done")}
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
            <label><LocalizedUiText id="ui.label-name"/><input
                required
                maxLength={48}
                value={draft.name}
                placeholder={localizedUi("ui.project-label-example")}
                onChange={(e) => fill({ ...draft, name: e.target.value })}
              />
            </label>
            <div className="label-palette" role="group" aria-label={localizedUi("ui.label-color")}>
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
            <label><LocalizedUiText id="ui.aliases"/><input
                value={draft.aliases}
                placeholder={localizedUi("ui.goe-competency-assessment")}
                onChange={(e) => fill({ ...draft, aliases: e.target.value })}
              />
            </label>
            <label><LocalizedUiText id="ui.description"/><input
                maxLength={240}
                value={draft.description}
                placeholder={localizedUi("ui.how-the-team-uses-this-label")}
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
              /><LocalizedUiText id="ui.inherit-by-children-when-assigned-to"/></label>
            <p><LocalizedUiText id="ui.shared-label-for-the-current-team"/></p>
            {deleting && editing ? (
              <>
                <p role="alert">
                  ‘{editing.name}<LocalizedUiText id="ui.label-and-all-assignments-will-be"/></p>
                <footer>
                  <button type="button" onClick={() => remove(false)}><LocalizedUiText id="ui.cancel"/></button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      save('labels/' + editing.id, 'DELETE', {
                        revision: editing.revision,
                      })
                    }
                  ><LocalizedUiText id="ui.confirm-label-deletion"/></button>
                </footer>
              </>
            ) : (
              <footer>
                {editing && (
                  <button
                    type="button"
                    onClick={() => remove(true)}
                    disabled={busy}
                  ><LocalizedUiText id="ui.delete-label"/></button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    edit(undefined);
                    fail('');
                  }}
                ><LocalizedUiText id="ui.cancel"/></button>
                <button
                  type="submit"
                  className="primary"
                  disabled={!draft.name.trim() || busy}
                >
                  {editing ? localizedUi("ui.save-changes-2") : localizedUi("ui.create-label")}
                </button>
              </footer>
            )}
          </form>
        )}
      </dialog>
    </section>
  );
}
