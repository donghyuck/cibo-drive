import { useEffect, useRef, useState } from 'react';
import { ChevronRight, FolderOpen, ArrowLeft, FolderInput } from 'lucide-react';
import { api, post } from './drive-api';
import { DocumentIcon } from './document-art';
import { DriveFolderIcon } from './drive-folder-icon';
import { CloseButton } from './workspace-buttons';
import { fileSize } from './file-table';

type Provider = 'gitlab' | 'svn';
type Repo = { id: string; label: string };
type Item = {
  path: string;
  folder: boolean;
  version: string;
  size: number | null;
};
type Listing = { items: Item[]; nextPage?: number | null };
const basename = (path: string) => path.split('/').at(-1)!;

export function RepositoryFileImport({
  parent,
  destination,
  close,
  updated,
}: {
  parent: string;
  destination: string;
  close: () => void;
  updated: (n: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [provider, choose] = useState<Provider>('svn');
  const [repos, setRepos] = useState<Repo[]>([]);
  const [id, setId] = useState('');
  const [directory, go] = useState('');
  const [query, search] = useState('');
  const [page, setPage] = useState(1);
  const [listing, setListing] = useState<Listing>();
  const [selected, setSelected] = useState<Item[]>([]);
  const [review, setReview] = useState(false);
  const [error, fail] = useState('');
  const [retry, reload] = useState(0);
  const [done, progress] = useState<number | null>(null);
  const busy = done !== null;
  const parts = directory ? directory.split('/') : [];
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    fail('');
    if (!id) {
      api(provider === 'svn' ? 'personal-svn' : 'gitlab', { signal })
        .then((data) => {
          if (signal.aborted) return;
          const choices: Repo[] =
            provider === 'svn'
              ? data.connections.map(
                  (c: { id: string; address: string; username: string }) => ({
                    id: c.id,
                    label: c.address + ' · ' + c.username,
                  }),
                )
              : data.projects.map(
                  (p: { bindingId: string; path: string; origin: string }) => ({
                    id: p.bindingId,
                    label: p.path + ' · ' + p.origin,
                  }),
                );
          setRepos(choices);
          if (choices.length === 1) setId(choices[0].id);
          if (!choices.length)
            fail(
              '플러그인에서 ' +
                (provider === 'svn' ? 'SVN 저장소' : 'GitLab 프로젝트') +
                '를 먼저 연결하세요.',
            );
        })
        .catch((e) => {
          if (!signal.aborted) fail(e.message);
        });
    } else {
      setListing(undefined);
      api('repository-import/list', {
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, id, directory, page }),
      })
        .then((result: Listing) => {
          if (!signal.aborted) setListing(result);
        })
        .catch((e) => {
          if (!signal.aborted) fail(e.message);
        });
    }
    return () => request.abort();
  }, [provider, id, directory, page, retry]);
  function navigate(path: string) {
    setListing(undefined);
    search('');
    go(path);
    setPage(1);
  }
  function change(next: Provider, repo: string) {
    if (
      selected.length &&
      !window.confirm('저장소를 변경하면 선택한 파일이 해제됩니다. 계속할까요?')
    )
      return;
    if (provider !== next) setRepos([]);
    choose(next);
    setId(repo);
    setSelected([]);
    navigate('');
  }
  function toggle(item: Item) {
    setSelected((prev) =>
      prev.some((x) => x.path === item.path)
        ? prev.filter((x) => x.path !== item.path)
        : [...prev, item],
    );
  }
  async function copy() {
    if (busy || !selected.length) return;
    progress(0);
    fail('');
    let count = 0;
    const failed: Item[] = [],
      errors: string[] = [];
    for (const item of selected) {
      if (!dialog.current?.open) break;
      try {
        await post('repository-import/file', {
          provider,
          id,
          parent,
          path: item.path,
          version: item.version,
          size: item.size,
        });
        count++;
      } catch (e) {
        failed.push(item);
        errors.push(basename(item.path) + ' · ' + (e as Error).message);
      }
      progress(count + failed.length);
    }
    if (count) updated(count);
    if (!failed.length) {
      close();
      return;
    }
    setSelected(failed);
    fail(errors.join('\n'));
    progress(null);
  }
  const visible = review ? selected : (listing?.items ?? []).filter(item =>
    item.folder || basename(item.path).normalize('NFC').toLowerCase().includes(query.trim().normalize('NFC').toLowerCase()));
  return (
    <dialog
      className="folder-repository-status repo-files"
      ref={dialog}
      aria-labelledby="repo-files-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2 id="repo-files-title">
          {review ? '가져올 파일 확인' : '외부 저장소에서 파일 가져오기'}
        </h2>
        <CloseButton label="닫기" disabled={busy} onClick={close} />
      </header>
      <div className="repo-target">
        <FolderInput size={16} />
        저장 위치 <strong>{destination}</strong>
      </div>
      {!review ? (
        <div className="repo-source">
          <div
            className="segmented-control"
            role="group"
            aria-label="버전 관리"
          >
            {(['svn', 'gitlab'] as const).map((p) => (
              <button
                key={p}
                aria-pressed={provider === p}
                onClick={() => {
                  if (p !== provider) change(p, '');
                }}
              >
                <img
                  src={
                    '/providers/' + (p === 'svn' ? 'subversion' : p) + '.svg'
                  }
                  width={18}
                  height={18}
                  alt=""
                />
                {p === 'svn' ? 'SVN' : 'GitLab'}
              </button>
            ))}
          </div>
          <select
            className="form-select"
            aria-label="리포지토리"
            value={id}
            onChange={(e) => change(provider, e.target.value)}
          >
            <option value="" disabled>
              리포지토리 선택
            </option>
            {repos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.label}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <strong>{repos.find((r) => r.id === id)?.label}</strong>
      )}
      {!review && id && (
        <div className="repo-search-row">
        <nav aria-label="저장소 경로">
          <button disabled={!directory} onClick={() => navigate('')}>
            <FolderOpen size={16} />
            최상위
          </button>
          {parts.map((part, i) => (
            <button
              key={i}
              disabled={i === parts.length - 1}
              onClick={() => navigate(parts.slice(0, i + 1).join('/'))}
            >
              <ChevronRight size={14} />
              {part}
            </button>
          ))}
        </nav>
        <input type="search" aria-label="파일명 검색" placeholder={provider==='gitlab'?'현재 페이지 파일명 검색':'현재 폴더 파일명 검색'} value={query} onChange={e=>search(e.target.value)}/>
        </div>
      )}
      {error && (
        <div role="alert">
          {error}
          {!review && (
            <button onClick={() => reload((n) => n + 1)}>다시 조회</button>
          )}
        </div>
      )}
      <div className="repo-entries" key={review ? 'review' : directory + page}>
        {!review && !listing && !error && (
          <p role="status">
            {!id && repos.length
              ? '리포지토리를 선택하세요.'
              : '목록을 불러오는 중…'}
          </p>
        )}
        {!review && listing && !listing.items.length && (
          <p>이 폴더는 비어 있습니다.</p>
        )}
        {!review && listing && query.trim() && !visible.some(item=>!item.folder) && <p>일치하는 파일이 없습니다.</p>}
        {visible.map((item) => {
          const name = basename(item.path);
          const checked = selected.some((x) => x.path === item.path);
          return item.folder ? (
            <button
              key={item.path}
              className="repo-row"
              onClick={() => navigate(item.path)}
            >
              <DriveFolderIcon size={20} />
              <span>{name}</span>
              <ChevronRight size={16} />
            </button>
          ) : (
            <label key={item.path} className="repo-row" data-selected={checked}>
              <input
                className="catalog-select-file"
                type="checkbox"
                checked={checked}
                disabled={busy}
                aria-label={item.path + ' 선택'}
                onChange={() => {
                  toggle(item);
                  if (review && selected.length === 1) setReview(false);
                }}
              />
              <DocumentIcon name={name} />
              <span>
                {name}
                {review && item.path !== name && <small>{item.path}</small>}
              </span>
              <small>{item.size === null ? '' : fileSize(item.size)}</small>
            </label>
          );
        })}
      </div>
      {!review && (page > 1 || listing?.nextPage) && (
        <div className="repo-pages">
          <button
            disabled={page === 1 || !listing}
            onClick={() => setPage(page - 1)}
          >
            이전
          </button>
          {page}
          <button
            disabled={!listing?.nextPage}
            onClick={() => setPage(listing!.nextPage!)}
          >
            다음
          </button>
        </div>
      )}
      <small>
        선택한 파일만 한 번 복사합니다. 폴더를 연결하거나 같은 이름의 파일을 덮어쓰지 않습니다.
        {provider === 'gitlab' ? ' · 기본 브랜치' : ''}
      </small>
      <footer>
        {busy ? (
          <span role="status">
            가져오는 중 {done} / {selected.length}
          </span>
        ) : review ? (
          <button
            onClick={() => {
              setReview(false);
              fail('');
              reload((n) => n + 1);
            }}
          >
            <ArrowLeft size={15} />
            다시 선택
          </button>
        ) : (
          <button disabled={!selected.length} onClick={() => setSelected([])}>
            선택 해제
          </button>
        )}
        <button
          className="primary"
          disabled={busy || !selected.length}
          onClick={() => {
            if (review) void copy();
            else {
              fail('');
              setReview(true);
            }
          }}
        >
          선택한 파일 {selected.length}개 {review ? '가져오기' : '확인'}
        </button>
      </footer>
    </dialog>
  );
}
