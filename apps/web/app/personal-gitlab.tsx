import { SettingSwitch } from './setting-switch';
import { useEffect, useState } from 'react';
import {
  Folder,
  FileText,
  ChevronRight,
  GitBranch,
  Plus,
  Search, Tags,
} from 'lucide-react';
import { api, post } from './drive-api';
import {
  PluginBrowseActions,
  PluginConnectDialog,
  PluginConnectionRow,
  PluginDirectoryEmpty,
  type PluginView,
} from './plugin-directory';
type Project = {
  bindingId: string;
  connectionId: string;
  projectId: string;
  path: string;
  origin: string;
  reviewEnabled: boolean;
  labels: string[];
};
type Catalog = {
  configured: boolean;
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
              placeholder="기본 브랜치"
              aria-label="브랜치 또는 SHA"
              value={ref}
              onChange={(e) => branch(e.target.value)}
            />
            {tab === 'search' && (
              <input
                required
                placeholder="코드 검색어"
                aria-label="코드 검색어"
                value={q}
                onChange={(e) => search(e.target.value)}
              />
            )}
            <button type="submit">
              <Search size={15} /> 조회
            </button>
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
            {tab === 'tree' ? '상위 폴더' : '목록'}
          </button>
          <small>{route.path || route.sha || ''}</small>
        </div>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : !result ? (
        <p role="status">
          {route.kind === 'search' && !route.query
            ? '검색어를 입력하세요.'
            : '조회 중…'}
        </p>
      ) : (
        <>
          {!result.items.length && <p>조회된 항목이 없습니다.</p>}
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
                    <small>일부 내용이 생략되었습니다.</small>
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
              >
                이전
              </button>
            )}
            {result.nextPage && (
              <button
                onClick={() => setRoute({ ...route, page: result.nextPage! })}
              >
                다음
              </button>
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
      {error && !editing && <p role="alert">{error}</p>}
      {data && tab === 'browse' && (
        <article className="plugin-card">
          {icon}
          <div>
            <strong>GitLab</strong>
            <p>
              프로젝트에 공통 라벨을 붙이고 코드, 변경 이력, 이슈와 MR을 읽기
              전용으로 조회합니다.
            </p>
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
              <small>서버 설정 필요</small>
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
            message="연결된 GitLab 계정이 없습니다."
            action="GitLab 둘러보기"
            onAction={browse}
          />
        ))}
      {editing && data && (
        <PluginConnectDialog
          title="GitLab 연결"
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
            <p>
              개인 액세스 토큰에 read_api 권한만 부여하세요. 같은 서버와 계정을
              다시 등록하면 토큰만 교체됩니다.
            </p>
            <ol className="connection-howto"><li>아래 목록에서 회사에서 사용하는 GitLab 서버를 선택하세요. 주소가 없다면 관리자에게 등록을 요청하세요.</li><li>해당 GitLab에 로그인하고 프로필 설정의 Access tokens 메뉴에서 개인 액세스 토큰을 생성하세요. 이름은 Cibo Drive, 권한은 read_api를 선택하고 만료일을 지정하세요.</li><li>생성한 토큰을 복사해 아래에 붙여 넣고 연결한 뒤 사용할 프로젝트를 추가하세요.</li></ol>
            <p>{data.origins.filter(origin=>origin.startsWith('https://')).map(origin=><span key={origin}><a href={origin} target="_blank" rel="noopener noreferrer">{origin} ↗</a> · </span>)}<a href="https://docs.gitlab.com/user/profile/personal_access_tokens/" target="_blank" rel="noopener noreferrer">GitLab 공식 토큰 발급 안내</a></p>
            <label>
              서버
              <select
                name="origin"
                disabled={busy}
                onChange={() => {
                  checked(false);
                  fail('');
                }}
              >
                {data.origins.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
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
              {reachable ? '서버 응답 확인됨' : '토큰 없이 서버 연결 확인'}
            </button>
            <label>
              개인 액세스 토큰
              <input
                required
                type="password"
                name="token"
                autoComplete="new-password"
                minLength={8}
                maxLength={512}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <button className="plugin-connect-primary" disabled={busy}>
              {busy ? '계정 확인 중…' : '확인 후 연결'}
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
            >
              계정 연결 해제
            </button>
          </div>
          <h3>프로젝트 추가</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              discover();
            }}
          >
            <select
              aria-label="탐색 대상"
              value={groups ? 'groups' : 'projects'}
              onChange={(e) => {
                groupMode(e.target.value === 'groups');
                chooseGroup(undefined);
                search('');
                show(undefined);
              }}
            >
              <option value="projects">내 프로젝트</option>
              <option value="groups">그룹</option>
            </select>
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
              aria-label="GitLab 검색"
              placeholder="이름 또는 경로"
            />
            <button disabled={busy}>
              <Search size={15} /> 찾기
            </button>
          </form>
          {hits && (
            <div className="gl-results">
              {!hits.items.length && <p>검색 결과가 없습니다.</p>}
              {hits.items.map((h) => {
                const already = linked.some(
                  (p) => p.projectId === String(h.id),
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
                      >
                        프로젝트 보기
                      </button>
                    ) : (
                      <button
                        disabled={busy || already}
                        onClick={() =>
                          void run(async () => {
                            const p = await post('gitlab/projects', {
                              connectionId: settingsId,
                              projectId: h.id,
                            });
                            await reload();
                            setLabelQuery(''); setEditingLabels(p.id);
                          })
                        }
                      >
                        <Plus size={14} />
                        {already ? '연결됨' : '프로젝트 연결'}
                      </button>
                    )}
                  </div>
                );
              })}
              {hits.nextPage && (
                <button
                  disabled={busy}
                  onClick={() => discover(hits.nextPage!)}
                >
                  다음 결과
                </button>
              )}
            </div>
          )}
          <h3>연결한 프로젝트 · {linked.length}개</h3>
          {!linked.length && (
            <p>
              그룹이나 프로젝트를 찾아 연결하세요. 에이전트 조회는 기본적으로
              꺼져 있습니다.
            </p>
          )}
          {linked.map((p) => (
            <div className="gl-project" key={p.bindingId}>
              <div className="gl-line">
                <strong className="gl-path"><GitBranch size={16}/>{p.path}</strong>
                <button type="button" aria-haspopup="dialog" onClick={()=>open(p.bindingId)}>
                  <Search size={16}/>프로젝트 조회
                </button>
                <button type="button" aria-expanded={editingLabels===p.bindingId}
                  disabled={busy} onClick={()=>{setLabelQuery('');setEditingLabels(editingLabels===p.bindingId?undefined:p.bindingId)}}>
                  <Tags size={16}/>{editingLabels===p.bindingId?'라벨 닫기':p.labels.length?'라벨 변경':'라벨 지정'}
                </button>
              </div>
              <div className="gl-tabs gl-assigned">
                {data.labels.filter(l=>p.labels.includes(l.id)).map(l=>
                  <button type="button" key={l.id} onClick={()=>{setLabelQuery('');setEditingLabels(p.bindingId)}}><Tags size={14}/>{l.name}</button>)}
                {!p.labels.length && <small>기존 프로젝트 폴더와 같은 공통 라벨을 지정해 자료를 함께 찾으세요.</small>}
              </div>
              {editingLabels===p.bindingId && <div className="gl-label-picker">
                <small>같은 라벨을 지정한 드라이브 자료와 연결됩니다. 선택하거나 해제하면 바로 저장됩니다.</small>
                {data.labels.length ? <>
                  <input type="search" placeholder="라벨 이름 또는 별칭 검색" aria-label="공통 라벨 검색" value={labelQuery} onChange={e=>setLabelQuery(e.target.value)}/>
                  <div className="gl-tabs" aria-label="공통 라벨">
                    {matches.map(l=>{
                      const assigned=p.labels.includes(l.id);
                      return <button type="button" key={l.id} disabled={busy} aria-pressed={assigned}
                        onClick={()=>update(p, assigned?p.labels.filter(id=>id!==l.id):[...p.labels,l.id],p.reviewEnabled)}>
                        {assigned && <span aria-hidden="true">✓</span>}{l.name}
                      </button>
                    })}
                    {!matches.length&& <small>일치하는 라벨이 없습니다.</small>}
                  </div>
                </>:<small>드라이브에서 프로젝트 폴더를 선택하고 라벨 메뉴에서 공통 라벨을 만들어 주세요.</small>}
              </div>}
              <div className="gl-line">
                <SettingSwitch label="에이전트 조회" disabled={busy} checked={p.reviewEnabled}
                  description={p.reviewEnabled?'이 프로젝트의 코드와 이슈 등을 읽을 수 있습니다.':'에이전트의 프로젝트 접근이 차단되어 있습니다.'}
                  aria-label={p.path + ' 에이전트 조회'}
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
                >
                  연결 해제
                </button>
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
