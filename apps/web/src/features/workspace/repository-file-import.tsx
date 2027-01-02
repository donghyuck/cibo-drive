import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, FolderOpen, ArrowLeft, FolderInput } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import { DocumentIcon } from '../reader/document-art';
import { DriveFolderIcon } from './drive-folder-icon';
import { CloseButton } from '../../shared/ui/workspace-buttons';
import { fileSize } from '../team-drive/file-table';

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
  const {t:localizedUi}=useUiLocale();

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
          {review ? localizedUi("ui.review-files-to-import") : localizedUi("ui.import-file-from-external-storage")}
        </h2>
        <CloseButton label={localizedUi("ui.close")} disabled={busy} onClick={close} />
      </header>
      <div className="repo-target">
        <FolderInput size={16} /><LocalizedUiText id="ui.storage-location-2"/> <strong>{destination}</strong>
      </div>
      {!review ? (
        <div className="repo-source">
          <div
            className="segmented-control"
            role="group"
            aria-label={localizedUi("ui.version-control")}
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
          <Dropdown
            className="form-select"
            aria-label={localizedUi("ui.repository")}
            value={id}
            onChange={(e) => change(provider, e.target.value)}
          >
            <option value="" disabled><LocalizedUiText id="ui.select-repository"/></option>
            {repos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.label}
              </option>
            ))}
          </Dropdown>
        </div>
      ) : (
        <strong>{repos.find((r) => r.id === id)?.label}</strong>
      )}
      {!review && id && (
        <div className="repo-search-row">
        <nav aria-label={localizedUi("ui.repository-path")}>
          <button disabled={!directory} onClick={() => navigate('')}>
            <FolderOpen size={16} /><LocalizedUiText id="ui.top-level"/></button>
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
        <SearchInput aria-label={localizedUi("ui.search-filename")} placeholder={provider==='gitlab'?localizedUi("ui.search-filenames-on-this-page"):localizedUi("ui.search-filenames-in-current-folder")} value={query} onChange={e=>search(e.target.value)}/>
        </div>
      )}
      {error && (
        <div role="alert">
          {error}
          {!review && (
            <button onClick={() => reload((n) => n + 1)}><LocalizedUiText id="ui.fetch-again"/></button>
          )}
        </div>
      )}
      <div className="repo-entries" key={review ? 'review' : directory + page}>
        {!review && !listing && !error && (
          <p role="status">
            {!id && repos.length
              ? localizedUi("ui.choose-repository")
              : localizedUi("ui.loading-list")}
          </p>
        )}
        {!review && listing && !listing.items.length && (
          <p><LocalizedUiText id="ui.this-folder-is-empty"/></p>
        )}
        {!review && listing && query.trim() && !visible.some(item=>!item.folder) && <p><LocalizedUiText id="ui.no-matching-files"/></p>}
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
                aria-label={item.path + localizedUi("ui.select-3")}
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
          ><LocalizedUiText id="ui.previous"/></button>
          {page}
          <button
            disabled={!listing?.nextPage}
            onClick={() => setPage(listing!.nextPage!)}
          ><LocalizedUiText id="ui.next"/></button>
        </div>
      )}
      <small><LocalizedUiText id="ui.copy-only-the-selected-files-once"/>{provider === 'gitlab' ? localizedUi("ui.default-branch-2") : ''}
      </small>
      <footer>
        {busy ? (
          <span role="status"><LocalizedUiText id="ui.importing"/> {done} / {selected.length}
          </span>
        ) : review ? (
          <button
            onClick={() => {
              setReview(false);
              fail('');
              reload((n) => n + 1);
            }}
          >
            <ArrowLeft size={15} /><LocalizedUiText id="ui.choose-again"/></button>
        ) : (
          <button disabled={!selected.length} onClick={() => setSelected([])}><LocalizedUiText id="ui.clear-selection"/></button>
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
        ><LocalizedUiText id="ui.selected-files"/> {selected.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/> {review ? localizedUi("ui.import") : localizedUi("ui.confirm")}
        </button>
      </footer>
    </dialog>
  );
}
