import {SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useState } from 'react';
import { ChevronRight, Plus, ArrowLeft, Check } from 'lucide-react';
import { PluginConnectDialog } from '../workspace/plugin-directory';
import { DriveFolderIcon } from '../workspace/drive-folder-icon';
import { api, post } from '../../shared/api/drive-api';
import type { Connection } from './personal-drives';

type Root = Connection['roots'][number];
type Impact = {
  token: string;
  retained: number;
  outside: { name: string; repository: string }[];
};
type Choice = { mode: 'add' } | { mode: 'replace' | 'remove'; root: Root };
type Page = {
  current: Root;
  entries: (Root & { available?: boolean })[];
  cursor: string | null;
  parentId: string | null;
};
export function connectionPath(c: Connection) {
  return 'personal-drives/' + (c.provider === 'onedrive' ? '' : c.provider + '/') + c.id;
}

export function FolderLinks({
  entry,
  changed,
  open,
}: {
  entry: Connection;
  changed: (next: Connection) => void;
  open: (id: string) => void;
}) {
  const { label } = useDriveLocale();
  const [choice, setChoice] = useState<Choice>();
  const [notice, setNotice] = useState('');
  return (
    <section className="plugin-settings-section folder-links">
      <header>
        <h3>
          {label('연결된 폴더', 'Connected folders')}{' '}
          <small>{entry.roots.length} / 8</small>
        </h3>
        <button
          type="button"
          disabled={entry.roots.length >= 8}
          onClick={() => setChoice({ mode: 'add' })}
        >
          <Plus size={15} />
          {label('폴더 추가', 'Add folder')}
        </button>
      </header>
      {entry.roots.length ? (
        <ul>
          {entry.roots.map((root) => (
            <li key={root.id}>
              <button
                type="button"
                className="folder-link-name"
                title={root.name}
                onClick={() => open(root.id)}
              >
                <DriveFolderIcon size={19} />
                <span>{root.name}</span>
              </button>
              <button
                type="button"
                aria-label={root.name + label(' 연결 변경', ' change folder')}
                onClick={() => setChoice({ mode: 'replace', root })}
              >
                {label('변경', 'Change')}
              </button>
              <button
                type="button"
                aria-label={
                  root.name + label(' 연결 해제', ' disconnect folder')
                }
                onClick={() => setChoice({ mode: 'remove', root })}
              >
                {label('해제', 'Disconnect')}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>{label('연결된 폴더가 없습니다.', 'No folders connected.')}</p>
      )}
      <p className="personal-muted">
        {label(
          '폴더를 변경하거나 해제해도 계정 연결과 원본 파일은 유지됩니다.',
          'Changing or disconnecting a folder keeps your account and files intact.',
        )}
      </p>
      {notice && <p role="status"><UiMessage text={notice}/></p>}
      {choice && (
        <FolderLinkDialog
          entry={entry}
          choice={choice}
          close={() => setChoice(undefined)}
          saved={(next) => {
            changed(next);
            setChoice(undefined);
            setNotice(
              next.svnRetained || next.svnRemoved
                ? label(
                    `폴더 연결을 변경했습니다. SVN 연결 ${next.svnRetained ?? 0}개 유지 · ${next.svnRemoved ?? 0}개 해제`,
                    `Folder links updated. SVN links retained: ${next.svnRetained ?? 0}, disconnected: ${next.svnRemoved ?? 0}`,
                  )
                : choice.mode === 'add'
                  ? label('폴더를 추가했습니다.', 'Folder added.')
                  : choice.mode === 'replace'
                    ? label('연결 폴더를 변경했습니다.', 'Folder changed.')
                    : label(
                        '폴더 연결을 해제했습니다.',
                        'Folder disconnected.',
                      ),
            );
          }}
        />
      )}
    </section>
  );
}

export function FolderLinkDialog({
  entry,
  choice,
  close,
  saved,
}: {
  entry: Connection;
  choice: Choice;
  close: () => void;
  saved: (
    next: Connection & { svnRetained?: number; svnRemoved?: number },
  ) => void;
}) {
  const { label } = useDriveLocale();
  const [trail, setTrail] = useState<Root[]>([]);
  const [page, setPage] = useState<Page>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, wait] = useState(false);
  const [impact, setImpact] = useState<Impact>();
  const [retry, reload] = useState(0);
  const path = connectionPath(entry);
  const google = entry.provider === 'google';
  const removing = choice.mode === 'remove';
  const parent = trail.at(-1)?.id;
  const linked = entry.roots.some((root) => root.id === page?.current.id);
  const title = removing
    ? label('폴더 연결 해제', 'Disconnect folder')
    : choice.mode === 'add'
      ? label('폴더 추가', 'Add folder')
      : label('연결 폴더 변경', 'Change folder');
  function navigate(next: Root[]) {
    setTrail(next);
    setPage(undefined);
    setError('');
    setQuery('');
  }
  useEffect(() => {
    if (removing) return;
    const controller = new AbortController();
    const signal = controller.signal;
    async function load() {
      const params = new URLSearchParams({ select: '1' });
      if (parent) params.set('folder', parent);
      const found = new Map<string, Page['entries'][number]>(),
        seen = new Set<string>();
      let result: Page;
      do {
        result = await api(path + (google ? '/picker?' : '/folder?') + params, {
          signal,
        });
        if (signal.aborted) return;
        for (const item of result.entries) found.set(item.id, item);
        if (result.cursor) {
          if (seen.has(result.cursor) || seen.size >= 100)
            throw Error(
              label(
                '목록을 모두 확인하지 못했습니다.',
                'Incomplete folder list.',
              ),
            );
          seen.add(result.cursor);
          params.set('cursor', result.cursor);
        }
      } while (result.cursor);
      setPage({ ...result, entries: [...found.values()] });
    }
    void load().catch((e) => {
      if (!signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [path, google, parent, removing, retry]);
  const enabled = page && !linked && (entry.provider==='onedrive' || !!parent);
  async function save() {
    if (busy || (!removing && !enabled)) return;
    wait(true);
    setError('');
    try {
      const next =
        choice.mode === 'remove'
          ? await api(
              path + '/root?' + new URLSearchParams({ root: choice.root.id }),
              {
                method: 'DELETE',
                ...(impact
                  ? {
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ confirmSvn: impact.token }),
                    }
                  : {}),
              },
            )
          : await post(path + '/root', {
              folder: page!.current.id,
              ...(choice.mode === 'replace'
                ? { replace: choice.root.id, confirmSvn: impact?.token }
                : { add: true }),
            });
      saved(next);
    } catch (e) {
      const next = google ? (e as { svnImpact?: Impact }).svnImpact : undefined;
      setImpact(next);
      if (!next) setError((e as Error).message);
      wait(false);
    }
  }
  const entries = page?.entries.filter((i) =>
    i.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <PluginConnectDialog
      icon={<DriveFolderIcon size={24} />}
      title={title}
      busy={busy}
      onClose={close}
    >
      {choice.mode !== 'add' && !impact && (
        <p className="folder-link-current">
          <strong>{choice.root.name}</strong> ·{' '}
          {removing
            ? label(
                '이 폴더만 연결 해제합니다. 계정과 원본 파일은 유지됩니다.',
                'Only this folder will be disconnected. Your account and files will be kept.',
              )
            : label(
                '새로 연결할 폴더를 선택하세요.',
                'Open its replacement folder.',
              )}
        </p>
      )}
      {google && choice.mode !== 'add' && !impact && (
        <p className="folder-link-current">
          {label(
            '새 연결 범위에 남는 SVN 연결과 설정은 자동으로 유지됩니다. 범위를 벗어나는 연결은 해제 전에 확인합니다.',
            'SVN links still in scope will keep their settings. You can review links outside the new scope before disconnecting them.',
          )}
        </p>
      )}
      {impact && (
        <section className="svn-transfer-warning">
          <h3>{label('SVN 연결 해제 확인', 'Review SVN disconnections')}</h3>
          {!removing && (
            <p>
              {label('변경할 폴더', 'New folder')} · {page?.current.name}
            </p>
          )}
          <p>
            {label(
              `유지 ${impact.retained}개 · 해제 예정 ${impact.outside.length}개`,
              `Retain ${impact.retained} · Disconnect ${impact.outside.length}`,
            )}
          </p>
          <ul>
            {impact.outside.map((item, i) => (
              <li key={i}>
                <strong>{item.name}</strong>
                <small>{item.repository}</small>
              </li>
            ))}
          </ul>
          <p>
            {label(
              '목록에 표시된 연결의 비교 기준, 에이전트 검토 권한, 제외 규칙, 커밋 후보와 복구 기록이 삭제됩니다. Google Drive와 SVN의 원본 및 백업 파일은 유지됩니다.',
              'These links will lose comparison baselines, agent review access, exclusions, commit candidates and recovery records. Drive and SVN files and backup copies are kept.',
            )}
          </p>
        </section>
      )}
      {!removing && !impact && (
        <div className="folder-link-picker">
          <nav aria-label={label('선택 경로', 'Selected path')}>
            <button
              type="button"
              className="icon"
              aria-label={label('상위 폴더', 'Parent folder')}
              disabled={busy || !parent}
              onClick={() => navigate(trail.slice(0, -1))}
            >
              <ArrowLeft size={16} />
            </button>
            <span>
              {[
                entry.provider==='mybox'?'MYBOX':google ? label('내 드라이브', 'My Drive') : 'OneDrive',
                ...trail.map((i) => i.name),
              ].join(' / ')}
            </span>
          </nav>
          <SearchInput
            className="plain-search-input"
            placeholder={label('폴더명 검색', 'Search folders')}
            aria-label={label('폴더명 검색', 'Search folders')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="folder-link-options">
            {entries?.map((item) => (
              <button
                type="button"
                key={item.id}
                disabled={busy || item.available === false}
                onClick={() => navigate([...trail, item])}
              >
                <DriveFolderIcon size={18} />
                <span>{item.name}</span>
                {entry.roots.some((root) => root.id === item.id) && (
                  <Check size={15} aria-label={label('연결됨', 'Connected')} />
                )}
                <ChevronRight size={15} />
              </button>
            ))}
            {!page && !error && (
              <p role="status">
                {label('폴더를 불러오는 중…', 'Loading folders…')}
              </p>
            )}
            {entries?.length === 0 && (
              <p>
                {query
                  ? label('검색 결과가 없습니다.', 'No results.')
                  : label('하위 폴더가 없습니다.', 'No subfolders.')}
              </p>
            )}
            {error && !page && (
              <button
                type="button"
                onClick={() => {
                  setError('');
                  reload((n) => n + 1);
                }}
              >
                {label('다시 시도', 'Retry')}
              </button>
            )}
          </div>
          <small>
            {linked
              ? label('이미 연결된 폴더입니다.', 'Already connected.')
              : label(
                  '연결할 폴더를 열고 아래 버튼을 누르세요.',
                  'Open a folder, then confirm below.',
                )}
          </small>
        </div>
      )}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <footer className="folder-link-buttons">
        {impact && !removing && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setImpact(undefined)}
          >
            {label('다시 선택', 'Reselect')}
          </button>
        )}
        <button type="button" disabled={busy} onClick={close}>
          {label('취소', 'Cancel')}
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || (!removing && !enabled)}
          onClick={() => void save()}
        >
          {impact
            ? removing
              ? label('SVN 포함 해제', 'Disconnect including SVN')
              : label('해제 후 변경', 'Disconnect and change')
            : removing
              ? label('해제 확인', 'Confirm disconnect')
              : choice.mode === 'add'
                ? label('이 폴더 연결', 'Connect this folder')
                : label('이 폴더로 변경', 'Use this folder')}
        </button>
      </footer>
    </PluginConnectDialog>
  );
}
