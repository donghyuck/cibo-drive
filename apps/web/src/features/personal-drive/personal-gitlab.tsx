import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import { useEffect, useState } from 'react';
import {
  Folder,
  FileText,
  ChevronRight,
  GitBranch,
  Plus,
  Search, Tags,
} from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import {
  PluginBrowseActions,
  PluginConnectDialog,
  PluginConnectionRow,
  PluginDirectoryEmpty,
  type PluginView,
} from '../workspace/plugin-directory';
type Project = {
  bindingId: string;
  connectionId: string;
  projectId: string;
  path: string;
  origin: string;
  reviewEnabled: boolean;
  personal: boolean;
  labels: string[];
};
type Catalog = {
  configured: boolean;
  hasTeam: boolean;
  origins: string[];
  accounts: { id: string; origin: string; username: string }[];
  projects: Project[];
  labels: { id: string; name: string; aliases?: string[]; color: string }[];
};
type Hit = { id: number; path_with_namespace?: string; full_path?: string };
type Page<T> = { items: T[]; nextPage?: number | null };
const icon = (
  <span className="mail-provider-logo">
    <img src="/providers/gitlab.svg" width={26} height={26} alt="" />
  </span>
);
const sections = {
  tree: '파일',
  branches: '브랜치',
  search: '코드 검색',
  commits: '커밋',
  issues: '이슈',
  merge_requests: 'MR',
  pipelines: '파이프라인',
  wikis: 'Wiki',
};
type Row = Record<string, string | number | boolean>;
function Explorer({ project }: { project: Project }) {
  const {t:localizedUi}=useUiLocale();

  const [tab, select] = useState('tree'),
    [ref, branch] = useState(''),
    [q, search] = useState('');
  const [route, setRoute] = useState<Record<string, string | number>>({
    kind: 'tree',
  });
  const [result, set] = useState<Page<Row>>(),
    [error, fail] = useState('');
  function go(kind: string, options: Record<string, string | number> = {}) {
    setRoute({ kind, ...(ref.trim() ? { ref: ref.trim() } : {}), ...options });
  }
  useEffect(() => {
    let active = true;
    set(undefined);
    fail('');
    if (route.kind === 'search' && !route.query) return;
    post('gitlab/read', { bindingId: project.bindingId, ...route })
      .then((v) => {
        if (active) set(v);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [route, project.bindingId]);
  function open(row: Row) {
    if (route.kind === 'tree')
      go(row.type === 'tree' ? 'tree' : 'file', { path: String(row.path) });
    if (route.kind === 'search') go('file', { path: String(row.path) });
    if (route.kind === 'branches') {
      branch(String(row.name));
      select('tree');
      go('tree', { ref: String(row.name) });
    }
    if (route.kind === 'commits') go('diff', { sha: String(row.id) });
    if (route.kind === 'issues') go('issue', { iid: Number(row.iid) });
    if (route.kind === 'merge_requests')
      go('merge_request', { iid: Number(row.iid) });
    if (route.kind === 'pipelines') go('pipeline', { iid: Number(row.id) });
    if (route.kind === 'wikis') go('wiki', { path: String(row.slug) });
  }
  const detail = !(route.kind in sections);
  return (
    <section className="gl-explorer">
      <div className="gl-tabs">
        {Object.entries(sections).map(([k, v]) => (
          <button
            key={k}
            type="button"
            aria-pressed={tab === k}
            onClick={() => {
              select(k);
              search('');
              go(k);
            }}
          >
            {v}
          </button>
        ))}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go(tab, tab === 'search' ? { query: q.trim() } : {});
        }}
      >
        {['tree', 'search', 'commits'].includes(tab) && (
          <>
            <input
              placeholder={localizedUi("ui.default-branch")}
              aria-label={localizedUi("ui.branch-or-sha")}
              value={ref}
              onChange={(e) => branch(e.target.value)}
            />
            {tab === 'search' && (
              <input
                required
                placeholder={localizedUi("ui.code-search-query")}
                aria-label={localizedUi("ui.code-search-query")}
                value={q}
                onChange={(e) => search(e.target.value)}
              />
            )}
            <button type="submit">
              <Search size={15} /> <LocalizedUiText id="ui.view"/></button>
          </>
        )}
      </form>
      {(detail || route.path) && (
        <div className="gl-line">
          <button
            type="button"
            onClick={() => {
              if (tab === 'tree') {
                const p = String(route.path ?? '')
                  .split('/')
                  .slice(0, -1)
                  .join('/');
                go('tree', p ? { path: p } : {});
              } else go(tab, tab === 'search' ? { query: q } : {});
            }}
          >
            {tab === 'tree' ? localizedUi("ui.parent-folder") : localizedUi("ui.list")}
          </button>
          <small>{route.path || route.sha || ''}</small>
        </div>
      )}
      {error ? (
        <p role="alert"><UiMessage text={error}/></p>
      ) : !result ? (
        <p role="status">
          {route.kind === 'search' && !route.query
            ? localizedUi("ui.enter-a-search-query")
            : localizedUi("ui.loading-2")}
        </p>
      ) : (
        <>
          {!result.items.length && <p><LocalizedUiText id="ui.no-items-found"/></p>}
          <div className="gl-results">
            {result.items.map((row, i) => {
              const title = String(
                row.title ||
                  row.name ||
                  row.path ||
                  row.new_path ||
                  row.file_path ||
                  row.ref ||
                  row.id ||
                  '내용',
              );
              const meta = [
                row.iid ? '#' + row.iid : '',
                row.short_id,
                row.author,
                row.status || row.state,
                row.committed_date || row.updated_at,
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <div key={i}>
                  {!detail ? (
                    <button
                      type="button"
                      className="gl-hit"
                      onClick={() => open(row)}
                    >
                      {row.type === 'tree' ? (
                        <Folder size={16} />
                      ) : (
                        <FileText size={16} />
                      )}
                      <span>
                        {title}
                        <small>{meta}</small>
                      </span>
                      <ChevronRight size={15} />
                    </button>
                  ) : (
                    <strong>
                      {title} {meta}
                    </strong>
                  )}
                  {row.text && (detail || tab === 'search') ? (
                    <pre>{String(row.text)}</pre>
                  ) : null}
                  {(row.truncated || row.collapsed || row.too_large) && (
                    <small><LocalizedUiText id="ui.some-content-has-been-omitted"/></small>
                  )}
                </div>
              );
            })}
          </div>
          <div className="gl-line">
            {Number(route.page) > 1 && (
              <button
                onClick={() =>
                  setRoute({ ...route, page: Number(route.page) - 1 })
                }
              ><LocalizedUiText id="ui.previous"/></button>
            )}
            {result.nextPage && (
              <button
                onClick={() => setRoute({ ...route, page: result.nextPage! })}
              ><LocalizedUiText id="ui.next"/></button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
export function PersonalGitLab({
  tab,
  settingsId,
  onManage,
  back,
  browse,
}: {
  tab: PluginView;
  settingsId?: string;
  onManage: (id?: string) => void;
  back: () => void;
  browse: () => void;
}) {
  const {t:localizedUi,label}=useUiLocale();

  const [data, set] = useState<Catalog>(),
    [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [editing, edit] = useState(false);
  const [reachable, checked] = useState(false);
  const [groups, groupMode] = useState(false),
    [group, chooseGroup] = useState<Hit>(),
    [query, search] = useState(''),
    [hits, show] = useState<Page<Hit>>();
  const [editingLabels, setEditingLabels] = useState<string>();
  const [labelQuery, setLabelQuery] = useState('');
  const matches = data?.labels.filter(l =>
    [l.name, ...(l.aliases ?? [])].some(value => value.toLowerCase().includes(labelQuery.trim().toLowerCase()))
  ) ?? [];
  const [opened, open] = useState<string>();
  const [personalProject, setPersonalProject] = useState(false);
  const account = data?.accounts.find((c) => c.id === settingsId);
  const linked =
    data?.projects.filter((p) => p.connectionId === settingsId) ?? [];
  const reload = async () => {
    const v = await api('gitlab');
    set(v);
  };
  useEffect(() => {
    let active = true;
    api('gitlab')
      .then((v) => {
        if (active) set(v);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    show(undefined);
    open(undefined);
    setEditingLabels(undefined);
    setPersonalProject(false);
    chooseGroup(undefined);
    search('');
    groupMode(false);
    fail('');
  }, [settingsId, tab]);
  async function run(work: () => Promise<void>) {
    if (busy) return;
    wait(true);
    fail('');
    try {
      await work();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function remove(id: string) {
    await api('gitlab/connections/' + id, { method: 'DELETE' });
    await reload();
    if (settingsId === id) back();
  }
  function discover(page = 1, selectedGroup = group) {
    void run(async () => {
      show(undefined);
      show(
        await post('gitlab/discover', {
          connectionId: settingsId,
          groups: groups && !selectedGroup,
          groupId: selectedGroup?.id,
          query: query.trim() || undefined,
          page,
        }),
      );
    });
  }
  function update(p: Project, ids: string[], enabled: boolean) {
    void run(async () => {
      await api('gitlab/projects/' + p.bindingId, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labels: ids, reviewEnabled: enabled }),
      });
      await reload();
    });
  }
  return (
    <section aria-label="GitLab" className="plugin-directory-group gl-plugin">
      {error && !editing && <p role="alert"><UiMessage text={error}/></p>}
      {data && tab === 'browse' && (
        <article className="plugin-card">
          {icon}
          <div>
            <strong>GitLab</strong>
            <p><LocalizedUiText id="ui.attach-shared-labels-to-projects-and"/></p>
          </div>
          <div className="plugin-actions">
            {data.configured ? (
              <PluginBrowseActions
                name="GitLab"
                disabled={busy}
                connectAnother
                onConnect={() => {
                  fail('');
                  edit(true);
                }}
                onManage={
                  data.accounts.length
                    ? () =>
                        onManage(
                          data.accounts.length === 1
                            ? data.accounts[0].id
                            : undefined,
                        )
                    : undefined
                }
                removals={data.accounts.map((a) => ({
                  id: a.id,
                  name: a.origin + ' · ' + a.username,
                  remove: () => remove(a.id),
                }))}
              />
            ) : (
              <small><LocalizedUiText id="ui.server-configuration-required"/></small>
            )}
          </div>
        </article>
      )}
      {tab === 'connected' &&
        !settingsId &&
        data &&
        (data.accounts.length ? (
          data.accounts.map((a) => (
            <PluginConnectionRow
              key={a.id}
              icon={icon}
              name="GitLab"
              detail={a.origin + ' · ' + a.username}
              status={
                '프로젝트 ' +
                data.projects.filter((p) => p.connectionId === a.id).length +
                '개'
              }
              onSettings={() => onManage(a.id)}
            />
          ))
        ) : (
          <PluginDirectoryEmpty
            message={localizedUi("ui.no-gitlab-account-connected")}
            action={localizedUi("ui.browse-gitlab")}
            onAction={browse}
          />
        ))}
      {editing && data && (
        <PluginConnectDialog
          title={localizedUi("ui.connect-gitlab")}
          icon={icon}
          busy={busy}
          onClose={() => {
            checked(false);
            fail('');
            edit(false);
          }}
        >
          <form
            className="personal-mail-form svn-connection-form"
            onSubmit={(e) => {
              e.preventDefault();
              const f = e.currentTarget;
              const payload = Object.fromEntries(new FormData(f));
              void run(async () => {
                const saved = await post('gitlab/connections', payload);
                f.reset();
                await reload();
                edit(false);
                onManage(saved.id);
              });
            }}
          >
            <p><LocalizedUiText id="ui.grant-only-read-api-permission-to"/></p>
            <ol className="connection-howto"><li><LocalizedUiText id="ui.select-your-company-s-gitlab-server"/></li><li><LocalizedUiText id="ui.sign-in-to-that-gitlab-server"/></li><li><LocalizedUiText id="ui.copy-the-generated-token-into-the"/></li></ol>
            <p>{data.origins.filter(origin=>origin.startsWith('https://')).map(origin=><span key={origin}><a href={origin} target="_blank" rel="noopener noreferrer">{origin} ↗</a> · </span>)}<a href="https://docs.gitlab.com/user/profile/personal_access_tokens/" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.official-gitlab-token-guide"/></a></p>
            <label><LocalizedUiText id="ui.server"/><input
                name="origin" type="url" required placeholder="https://gitlab.com"
                list="gitlab-server-suggestions"
                defaultValue={data.origins.length===1?data.origins[0]:''}
                disabled={busy} onChange={()=>{checked(false);fail('');}}/>
              <datalist id="gitlab-server-suggestions">
                {[...new Set(['https://gitlab.com',...data.origins])].map(o=><option key={o} value={o}/>)}
              </datalist>
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                const origin = new FormData(e.currentTarget.form!).get(
                  'origin',
                );
                checked(false);
                void run(async () => {
                  await post('gitlab/probe', { origin });
                  checked(true);
                });
              }}
            >
              {reachable ? localizedUi("ui.server-response-verified") : localizedUi("ui.check-server-connection-without-token")}
            </button>
            <label><LocalizedUiText id="ui.personal-access-token"/><input
                required
                type="password"
                name="token"
                autoComplete="new-password"
                minLength={8}
                maxLength={512}
              />
            </label>
            {error && <p role="alert"><UiMessage text={error}/></p>}
            <button className="plugin-connect-primary" disabled={busy}>
              {busy ? localizedUi("ui.checking-account") : localizedUi("ui.verify-and-connect")}
            </button>
          </form>
        </PluginConnectDialog>
      )}
      {account && data && (
        <article className="gl-settings">
          <div className="gl-line">
            {icon}
            <strong>{account.username}</strong>
            <small>{account.origin}</small>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    '이 계정의 모든 팀에서 GitLab 연결과 라벨 지정을 해제합니다. GitLab 원본은 유지됩니다.',
                  )
                )
                  void run(() => remove(account.id));
              }}
            ><LocalizedUiText id="ui.disconnect-account"/></button>
          </div>
          <h3><LocalizedUiText id="ui.add-project"/></h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              discover();
            }}
          >
            <Dropdown
              aria-label={localizedUi("ui.browse-target")}
              value={groups ? 'groups' : 'projects'}
              onChange={(e) => {
                groupMode(e.target.value === 'groups');
                chooseGroup(undefined);
                search('');
                show(undefined);
              }}
            >
              <option value="projects"><LocalizedUiText id="ui.my-projects"/></option>
              <option value="groups"><LocalizedUiText id="ui.groups"/></option>
            </Dropdown>
            {group && (
              <button
                type="button"
                onClick={() => {
                  chooseGroup(undefined);
                  show(undefined);
                  search('');
                }}
              >
                {group.full_path} ×
              </button>
            )}
            <input
              value={query}
              onChange={(e) => search(e.target.value)}
              aria-label={localizedUi("ui.search-gitlab")}
              placeholder={localizedUi("ui.name-or-path")}
            />
            <button disabled={busy}>
              <Search size={15} /> <LocalizedUiText id="ui.find"/></button>
          </form>
          {data.hasTeam && <label><input type="checkbox" checked={personalProject} onChange={e=>setPersonalProject(e.target.checked)}/>{label('개인 프로젝트로 연결','Connect as personal project')}</label>}
          {hits && (
            <div className="gl-results">
              {!hits.items.length && <p><LocalizedUiText id="ui.no-search-results"/></p>}
              {hits.items.map((h) => {
                const already = linked.some(
                  (p) => p.projectId === String(h.id) && p.personal === (!data.hasTeam || personalProject),
                );
                return (
                  <div className="gl-line" key={h.id}>
                    <span>{h.full_path ?? h.path_with_namespace}</span>
                    {h.full_path ? (
                      <button
                        disabled={busy}
                        onClick={() => {
                          chooseGroup(h);
                          search('');
                          void run(async () =>
                            show(
                              await post('gitlab/discover', {
                                connectionId: settingsId,
                                groupId: h.id,
                              }),
                            ),
                          );
                        }}
                      ><LocalizedUiText id="ui.view-project"/></button>
                    ) : (
                      <button
                        disabled={busy || already}
                        onClick={() =>
                          void run(async () => {
                            const p = await post('gitlab/projects', {
                              connectionId: settingsId,
                              projectId: h.id, personal: personalProject,
                            });
                            await reload();
                            if(data.hasTeam&&!personalProject){setLabelQuery(''); setEditingLabels(p.id);}
                          })
                        }
                      >
                        <Plus size={14} />
                        {already ? localizedUi("ui.connected") : localizedUi("ui.connect-project")}
                      </button>
                    )}
                  </div>
                );
              })}
              {hits.nextPage && (
                <button
                  disabled={busy}
                  onClick={() => discover(hits.nextPage!)}
                ><LocalizedUiText id="ui.next-result"/></button>
              )}
            </div>
          )}
          <h3><LocalizedUiText id="ui.connected-projects"/> {linked.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></h3>
          {!linked.length && (
            <p><LocalizedUiText id="ui.find-and-connect-groups-or-projects"/></p>
          )}
          {linked.map((p) => (
            <div className="gl-project" key={p.bindingId}>
              <div className="gl-line">
                <strong className="gl-path"><GitBranch size={16}/>{p.path}</strong>
                <button type="button" aria-haspopup="dialog" onClick={()=>open(p.bindingId)}>
                  <Search size={16}/><LocalizedUiText id="ui.browse-project"/></button>
                {!p.personal && <button type="button" aria-expanded={editingLabels===p.bindingId}
                  disabled={busy} onClick={()=>{setLabelQuery('');setEditingLabels(editingLabels===p.bindingId?undefined:p.bindingId)}}>
                  <Tags size={16}/>{editingLabels===p.bindingId?localizedUi("ui.close-labels"):p.labels.length?localizedUi("ui.change-labels"):localizedUi("ui.assign-labels")}
                </button>}
                {p.personal && <small>{label('개인 프로젝트','Personal project')}</small>}
              </div>
              {!p.personal && <div className="gl-tabs gl-assigned">
                {data.labels.filter(l=>p.labels.includes(l.id)).map(l=>
                  <button type="button" key={l.id} onClick={()=>{setLabelQuery('');setEditingLabels(p.bindingId)}}><Tags size={14}/>{l.name}</button>)}
                {!p.labels.length && <small><LocalizedUiText id="ui.assign-the-same-shared-labels-as"/></small>}
              </div>}
              {!p.personal && editingLabels===p.bindingId && <div className="gl-label-picker">
                <small><LocalizedUiText id="ui.links-to-drive-materials-with-the"/></small>
                {data.labels.length ? <>
                  <SearchInput placeholder={localizedUi("ui.search-label-names-or-aliases")} aria-label={localizedUi("ui.search-shared-labels")} value={labelQuery} onChange={e=>setLabelQuery(e.target.value)}/>
                  <div className="gl-tabs" aria-label={localizedUi("ui.shared-labels")}>
                    {matches.map(l=>{
                      const assigned=p.labels.includes(l.id);
                      return <button type="button" key={l.id} disabled={busy} aria-pressed={assigned}
                        onClick={()=>update(p, assigned?p.labels.filter(id=>id!==l.id):[...p.labels,l.id],p.reviewEnabled)}>
                        {assigned && <span aria-hidden="true">✓</span>}{l.name}
                      </button>
                    })}
                    {!matches.length&& <small><LocalizedUiText id="ui.no-matching-labels"/></small>}
                  </div>
                </>:<small><LocalizedUiText id="ui.select-a-project-folder-in-drive"/></small>}
              </div>}
              <div className="gl-line">
                <SettingSwitch label={localizedUi("ui.agent-access")} disabled={busy} checked={p.reviewEnabled}
                  description={p.reviewEnabled?localizedUi("ui.read-code-and-issues-in-this"):localizedUi("ui.agent-project-access-is-blocked")}
                  aria-label={p.path + localizedUi("ui.agent-access-3")}
                  onChange={() => {
                    if (
                      !p.reviewEnabled &&
                      !window.confirm(
                        '내 Cibo Drive 에이전트 연결에서 이 프로젝트의 코드, 이슈, MR, 파이프라인 및 Wiki를 읽을 수 있도록 허용할까요?',
                      )
                    )
                      return;
                    update(p, p.labels, !p.reviewEnabled);
                  }}
                />
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Cibo Drive에서 이 프로젝트 연결을 해제할까요?',
                      )
                    )
                      void run(async () => {
                        await api('gitlab/projects/' + p.bindingId, {
                          method: 'DELETE',
                        });
                        await reload();
                      });
                  }}
                ><LocalizedUiText id="ui.disconnect"/></button>
              </div>
              {opened === p.bindingId && (
                <PluginConnectDialog title={p.path} icon={icon} busy={false} onClose={()=>open(undefined)}>
                  <Explorer project={p} />
                </PluginConnectDialog>
              )}
            </div>
          ))}
        </article>
      )}
    </section>
  );
}
