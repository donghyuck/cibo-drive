import { CatalogOptions, catalogLabels, matchesCatalog, type CatalogType } from './catalog-fields';
import { useEffect, useRef, useState, type DragEvent, type ReactNode, type HTMLAttributes } from 'react';
import {
  Eye,
  MessageCircleQuestion,
  FolderInput,
  Ellipsis,
  Trash2,
  ArrowDownAZ,
  ArrowUpZA,
  ChevronRight,
  FileText,
  Folder as FolderIcon,
  FolderPlus,
  Home,
  ArrowUp,
  LayoutGrid,
  List,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { FileActions, type FileAction } from './file-actions';
import { EntryTools, SpaceLookup, type DriveItem } from './entry-tools';
import { MoveConfirmation, type MoveRequest } from './move-confirmation';
import { EvidenceSearch, type EvidenceHit } from './evidence-search';
import { FirstQuestion } from './first-question';
import { FilePreview } from './file-preview';
import { api, post } from './drive-api';
import { FileTable, fileSize, fileType, type FileSortKey } from './file-table';


export type Folder = {
  uploadLimitMiB: number;
  current: { id: string; name: string; parent_id: string | null };
  entries: {
    id: string;
    name: string;
    folder: boolean;
    file_count?: number;
    document_type?:CatalogType;
    project?:string|null;
    size: number | null;
    registered_at: string | null;
    thumbnail?: {
      image: boolean;
      excerpt: string | null;
      pending: boolean;
    } | null;
  }[];
};
export function FileBrowser({
  initial,
  accountId,
  canPurge,
  canClassify,
  writable,
}: {
  initial: Folder;
  accountId: string;
  canPurge: boolean;
  canClassify:boolean;
  writable: boolean;
}) {
  const [folder, setFolder] = useState(initial);
  const [questionFile,setQuestionFile] = useState('');
  const guideKey = 'cibo.first-question.'+accountId+'.'+initial.current.id;
  useEffect(()=>{
    try {setQuestionFile(sessionStorage.getItem(guideKey) ?? '');} catch {}
  },[guideKey]);
  function showQuestion(id:string) {
    setQuestionFile(id);
    try {if(id) sessionStorage.setItem(guideKey,id); else sessionStorage.removeItem(guideKey);} catch {}
  }
  const uploadHint = `파일당 최대 ${folder.uploadLimitMiB} MiB · PDF, DOCX, TXT, MD, EPUB`;
  const [trail, setTrail] = useState([initial.current]);
  const [preview, setPreview] = useState<
    (Pick<DriveItem, 'id' | 'name'> & { source?: EvidenceHit; replaced?: boolean }) | null
  >(null);
  const [lookup, setLookup] = useState<'search' | 'trash' | 'evidence' | null>(
    null,
  );
  const [moveFrom, setMoveFrom] = useState<string | null>(null);
  const [context, setContext] = useState<{item:DriveItem;point:{x:number;y:number}}|null>(null);
  const [initialAction, setInitialAction] = useState<Exclude<FileAction,'open'|'question'>>();
  const [managed, setManaged] = useState<DriveItem | null>(null);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('전체');
  const [descending, setDescending] = useState(false);
  const [grid, setGrid] = useState(true);
  const [sortKey, setSortKey] = useState<FileSortKey>('name');
  const [desktopList, setDesktopList] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 900px)');
    const update = () => setDesktopList(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);
  function setSort(key: FileSortKey) {
    setDescending(key === sortKey ? !descending : key === 'date' || key === 'size');
    setSortKey(key);
  }
  useEffect(() => {
    try {
      setGrid(localStorage.getItem('cibo-view') !== 'list');
    } catch {}
  }, []);
  function chooseView(cards: boolean) {
    setGrid(cards);
    try {
      localStorage.setItem('cibo-view', cards ? 'grid' : 'list');
    } catch {}
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const internalDrag = useRef<DriveItem | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [move, setMove] = useState<MoveRequest | null>(null);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const id = query.get('file');
    if (!id) return;
    const values = ['segment', 'offset', 'length'].map((k) =>
      Number(query.get(k) ?? 0),
    );
    if (
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
      !values.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      values[0] > 8192
    ) {
      setError('올바르지 않은 출처 링크입니다.');
      return;
    }
    const [segment, offset, length] = values;
    const c = new AbortController();
    void api('files/' + id + '/text?offset=' + segment, { signal: c.signal })
      .then((data) => {
        if (c.signal.aborted) return;
        if (Number(query.get('revision') ?? 0) !== data.revision) {
          setPreview({ id, name: data.name, replaced:true });
          return;
        }
        const part = data.segments[0];
        if (!part)
          throw new Error(
            '출처 구간을 찾을 수 없습니다. 문서를 다시 검색하세요.',
          );
        setPreview({
          id,
          name: data.name,
          source: {
            ...part,
            revision: data.revision,
            segment,
            offset,
            fileId: id,
            name: data.name,
            path: [],
            text: Array.from(part.text as string)
              .slice(offset, length ? offset + length : undefined)
              .join(''),
          },
        });
      })
      .catch((err) => {
        if (!c.signal.aborted) setError(err.message);
      });
    return () => c.abort();
  }, []);
  const current = folder.current;
  useEffect(() => {
    if (!folder.entries.some((e) => e.thumbnail?.pending)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api('folder?id=' + encodeURIComponent(folder.current.id), {
        signal: controller.signal,
      })
        .then((next) => {
          if (!controller.signal.aborted)
            setFolder((old) => (old === folder ? next : old));
        })
        .catch(() => {});
    }, 5000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [folder]);
  async function perform(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const read = (id: string): Promise<Folder> =>
    api('folder?id=' + encodeURIComponent(id));
  function navigate(id: string) {
    void perform(async () => {
      const next = await read(id),
        index = trail.findIndex((item) => item.id === id);
      setFolder(next);
      setTrail(
        index < 0 ? [...trail, next.current] : trail.slice(0, index + 1),
      );
      setQuery('');
      setFilter('전체');
    });
  }
  function dragStart(e: DragEvent, item: DriveItem) {
    if (!writable || busy) {
      e.preventDefault();
      return;
    }
    internalDrag.current = item;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-cibo-item', item.id);
  }
  function endDrag() {
    internalDrag.current = null;
    setOverId(null);
  }
  function dropTarget(id: string, path: string) {
    const valid = (e: DragEvent) =>
      writable &&
      !busy &&
      internalDrag.current !== null &&
      id !== current.id &&
      id !== internalDrag.current.id &&
      e.dataTransfer.types.includes('application/x-cibo-item');
    return {
      'data-drop-active': overId === id || undefined,
      onDragOver: (e: DragEvent) => {
        if (!valid(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setOverId(id);
      },
      onDragLeave: (e: DragEvent) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          setOverId((old) => (old === id ? null : old));
      },
      onDrop: (e: DragEvent) => {
        if (!valid(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const item = internalDrag.current!;
        if (e.dataTransfer.getData('application/x-cibo-item') === item.id) {
          setMove({
            item,
            source: {
              id: current.id,
              path: trail.map((t) => t.name).join(' / '),
            },
            destination: { id, path },
          });
        }
        endDrag();
      },
    };
  }
  function upload(files: File[]) {
    if (!writable || !files.length) return;
    void perform(async () => {
      let count = 0;
      try {
        const {limitMiB:maxFileMiB} = await api('upload-policy');
        setFolder(previous => ({...previous, uploadLimitMiB:maxFileMiB}));
        for (const file of files) {
          if (file.size > maxFileMiB * 1024 * 1024)
            throw new Error(
              `${file.name} · 파일당 최대 ${maxFileMiB} MiB까지 업로드할 수 있습니다.`,
            );
          setNotice(file.name + ' 업로드 중…');
          try {
            const uploaded = await api(
              'files?' +
                new URLSearchParams({ parent: current.id, name: file.name }),
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: file,
              },
            );
            showQuestion(uploaded.id);
          } catch (e) {
            throw new Error(file.name + ' · ' + (e as Error).message);
          }
          count++;
        }
      } finally {
        setNotice(count ? count + '개 파일을 업로드했습니다.' : '');
        if (count) {
          setQuery('');
          setFilter('전체');
          setFolder(await read(current.id));
        }
      }
    });
  }
  const term = query.trim().normalize().toLocaleLowerCase();
  const compact = /[가-힣]/u.test(term) ? term.replace(/\s+/gu, '') : '';
  function nameRank(name: string) {
    const n = name.normalize().toLocaleLowerCase();
    if (!term || n === term) return 0;
    if (n.replace(/\.[^.]+$/, '') === term) return 1;
    if (n.includes(term)) return 2;
    return compact && n.replace(/\s+/gu, '').includes(compact) ? 3 : 4;
  }
  const [catalogFilter,setCatalogFilter] = useState('');
  const [projectFilter,setProjectFilter] = useState('');
  const projects = [...new Set(folder.entries.flatMap(item=>item.project?[item.project]:[]))].sort();
  const currentProject = projects.includes(projectFilter) ? projectFilter : '';
  const visible = folder.entries
    .filter(item => (filter === '전체' || (filter === '폴더') === item.folder) && nameRank(item.name)<4 &&
      (!catalogFilter || (!item.folder && matchesCatalog(item.document_type,catalogFilter))) &&
      (!currentProject || item.project===currentProject))
    .sort((a, b) => {
      const relevance = nameRank(a.name)-nameRank(b.name);
      if (relevance) return relevance;
      if (a.folder !== b.folder) return Number(b.folder) - Number(a.folder);
      let order = 0;
      if (sortKey === 'date') order = (a.registered_at ?? '').localeCompare(b.registered_at ?? '');
      if (sortKey === 'size') order = (a.size ?? -1) - (b.size ?? -1);
      if (sortKey === 'format') order = fileType(a).localeCompare(fileType(b), 'ko');
      if (sortKey === 'category') order = catalogLabels[a.document_type ?? 'unclassified'].localeCompare(catalogLabels[b.document_type ?? 'unclassified'], 'ko');
      if (sortKey === 'project') order = (a.project ?? '').localeCompare(b.project ?? '', 'ko');
      return (descending ? -1 : 1) * (order || a.name.localeCompare(b.name, 'ko', {numeric:true}));
    });
  function rowBindings(item: Folder['entries'][number]): HTMLAttributes<HTMLElement> {
    return {
      ...{ 'data-selected': context?.item.id === item.id || undefined },
      onContextMenu: (event) => {
        event.preventDefault();
        setContext({item, point: {x: event.clientX, y: event.clientY}});
      },
      onKeyDown: (event) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        setContext({item, point: {x: box.left + 24, y: box.top + 12}});
      },
      ...(item.folder ? dropTarget(
        item.id, [...trail.map((part) => part.name), item.name].join(' / '),
      ) : {}),
    };
  }
  function entryButton(item: Folder['entries'][number], body: ReactNode) {
    return <button
      draggable={writable && !busy}
      onDragStart={(event) => dragStart(event, item)}
      onDragEnd={endDrag}
      disabled={item.folder && busy}
      aria-label={item.folder ? undefined : item.name + ' 미리보기'}
      onClick={() => item.folder ? navigate(item.id) : setPreview(item)}
    >{body}</button>;
  }
  function entryActions(item: Folder['entries'][number]) {
    return writable ? (
      <span className="item-menu">
        {!item.folder && (
          <button
            className="icon quick-move"
            aria-label={item.name + ' 폴더로 이동'}
            title="폴더로 이동"
            onClick={() => {
              setMoveFrom(current.id);
              setManaged(item);
            }}
          >
            <FolderInput />
            <span>이동</span>
          </button>
        )}
        <button
          className="icon"
          aria-label={item.name + ' 관리'}
          title="항목 관리"
          onClick={() => setManaged(item)}
        >
          <Ellipsis />
        </button>
      </span>
    ) : null;
  }
  return (
    <section
      className="workspace"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (writable && !busy) setDragging(true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        upload(Array.from(e.dataTransfer.files));
      }}
      onDragLeave={(e) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          setDragging(false);
      }}
    >
      {lookup === 'evidence' && (
        <EvidenceSearch
          initialDocumentType={catalogFilter}
          initialProject={currentProject}
          close={() => setLookup(null)}
          open={(hit) => setPreview({ id: hit.fileId, name: hit.name, source: hit })}
        />
      )}
      {lookup !== 'evidence' && <header className="topbar">
        <div className="search">
          <Search />
          <input
            type="search"
            aria-label="현재 폴더 검색"
            placeholder="현재 폴더에서 검색"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="space-tools">
          <button className="ask-drive" onClick={() => setLookup('evidence')}>
            <MessageCircleQuestion />
            질문 검색
          </button>
          <button onClick={() => setLookup('search')}>
            <Search />
            파일명 검색
          </button>
          {(writable || canPurge) && (
            <button onClick={() => setLookup('trash')}>
              <Trash2 />
              휴지통
            </button>
          )}
        </div>
      </header>}
      {lookup !== 'evidence' && <div className="content">
        <nav className="crumbs" aria-label="폴더 경로">
          <button
            className="path-shortcut"
            disabled={busy || !current.parent_id}
            onClick={() => navigate(initial.current.id)}
            {...dropTarget(initial.current.id, trail[0].name)}
          >
            <Home />
            최상위로
          </button>
          <button
            className="path-shortcut"
            disabled={busy || !current.parent_id}
            onClick={() => {
              if (current.parent_id) navigate(current.parent_id);
            }}
            {...(current.parent_id
              ? dropTarget(
                  current.parent_id,
                  trail
                    .slice(0, -1)
                    .map((t) => t.name)
                    .join(' / '),
                )
              : {})}
          >
            <ArrowUp />한 단계 위로
          </button>
          <span className="crumb-divider" aria-hidden="true">
            /
          </span>
          {trail.map((part, i) => (
            <span key={part.id}>
              {i > 0 && <ChevronRight size={14} />}{' '}
              {i === trail.length - 1 ? (
                <span aria-current="page">{part.name}</span>
              ) : (
                <button
                  disabled={busy}
                  onClick={() => navigate(part.id)}
                  {...dropTarget(
                    part.id,
                    trail
                      .slice(0, i + 1)
                      .map((t) => t.name)
                      .join(' / '),
                  )}
                >
                  {part.name}
                </button>
              )}
            </span>
          ))}
        </nav>
        <div className="cover">
          <div className="heading">
            <div className="folder-heading">
              <span className="folder-heading-icon">
                <FolderIcon aria-hidden="true" />
              </span>
              <div>
                <h1>{current.name}</h1>
                <p>
                  폴더 {folder.entries.filter((i) => i.folder).length}개{' '}
                  <span>·</span> 파일{' '}
                  {folder.entries.filter((i) => !i.folder).length}개
                </p>
              </div>
            </div>
            {writable && (
              <div>
                <div className="actions">
                  <button
                    disabled={busy}
                    onClick={() => {
                      setName('');
                      setError('');
                      dialog.current?.showModal();
                    }}
                  >
                    <FolderPlus />새 폴더
                  </button>
                  <button
                    className="primary"
                    aria-describedby="upload-hint"
                    disabled={busy}
                    onClick={() => picker.current?.click()}
                  >
                    <Upload />
                    파일 업로드
                  </button>
                  <input
                    hidden
                    ref={picker}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.txt,.md,.epub"
                    aria-label="업로드할 파일"
                    aria-describedby="upload-hint"
                    onChange={(e) => {
                      upload(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
                </div>
                <small id="upload-hint">{uploadHint}</small>
              </div>
            )}
          </div>
        </div>
        <div className="tools">
          <div className="filters" aria-label="항목 종류">
            {['전체', '폴더', '파일'].map((f) => (
              <button
                key={f}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>
          <div className="catalog-filters">
            <select aria-label="자료 유형" value={catalogFilter} onChange={e=>setCatalogFilter(e.target.value)}>
              <option value="">모든 자료 유형</option><CatalogOptions/>
            </select>
            {projects.length>0 && <select aria-label="프로젝트 필터" value={currentProject} onChange={e=>setProjectFilter(e.target.value)}>
              <option value="">모든 프로젝트</option>{projects.map(project=><option key={project}>{project}</option>)}
            </select>}
          </div>
          <div className="display">
            <label className="file-sort-label">
              <select aria-label="정렬 기준" value={sortKey} onChange={event => setSort(event.target.value as FileSortKey)}>
                <option value="name">이름순</option><option value="date">등록일순</option><option value="size">크기순</option>
                <option value="format">형식순</option><option value="category">자료 유형순</option><option value="project">프로젝트순</option>
              </select>
            </label>
            <button
              className="sort"
              aria-label={
                ({date:'등록일',size:'크기',name:'이름',format:'형식',category:'자료 유형',project:'프로젝트'}[sortKey]) +
                (descending ? ' 오름차순으로 정렬' : ' 내림차순으로 정렬')
              }
              onClick={() => setDescending(!descending)}
            >
              {descending ? <ArrowUpZA /> : <ArrowDownAZ />}
            </button>
            <div className="switch">
              <button
                aria-label="목록 보기"
                aria-pressed={!grid}
                onClick={() => chooseView(false)}
              >
                <List />
              </button>
              <button
                aria-label="격자 보기"
                aria-pressed={grid}
                onClick={() => chooseView(true)}
              >
                <LayoutGrid />
              </button>
            </div>
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
        {(questionFile || current.id===initial.current.id) &&
          <FirstQuestion key={questionFile} fileId={questionFile} clear={()=>showQuestion('')}/>}
        {notice && <p role="status">{notice}</p>}
        {visible.length > 0 ? !grid && desktopList ? (
          <FileTable rows={visible} sortKey={sortKey} descending={descending} writable={writable}
            sort={setSort} rowProps={rowBindings} open={entryButton} actions={entryActions} />
        ) : (
          <>
            <div className={'list-head' + (grid ? ' hide' : '')}>
              <span>이름</span>
              <span>유형</span>
              <span>크기</span>
              <span>등록일</span>
              <span />
            </div>
            <ul className={grid ? 'items grid' : 'items'}>
              {visible.map((item) => {
                const type = fileType(item);
                const inside = (
                  <>
                    <span
                      className={
                        'file-icon ' +
                        (item.folder
                          ? 'folder'
                          : type === 'PDF'
                            ? 'pdf'
                            : 'doc')
                      }
                    >
                      {item.thumbnail?.image ? (
                        <img
                          className="art-thumbnail"
                          alt=""
                          draggable={false}
                          loading="lazy"
                          src={'/api/files/' + item.id + '/thumbnail'}
                        />
                      ) : item.folder ? (
                        <FolderIcon />
                      ) : (
                        <FileText />
                      )}
                      {grid && !item.thumbnail?.image && (
                        <span className="cover-glyph" aria-hidden="true">
                          {item.folder ? (
                            <FolderIcon />
                          ) : item.thumbnail?.excerpt ? (
                            <span className="excerpt-thumb">
                              {item.thumbnail.excerpt}
                            </span>
                          ) : (
                            <span className="sheet">
                              <b>{type}</b>
                              <i />
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="filename">
                      <span>{item.name}</span>
                      {item.folder && item.file_count !== undefined && (
                        <small className="folder-count">
                          {item.file_count === 0
                            ? '파일 없음'
                            : `하위 포함 파일 ${item.file_count}개`}
                        </small>
                      )}
                    </span>
                    <span className="kind">{type}</span>
                    <span className="entry-meta">
                      <span
                        aria-label="크기"
                        title={
                          item.size == null
                            ? undefined
                            : item.size.toLocaleString() + ' 바이트'
                        }
                      >
                        {fileSize(item.size)}
                      </span>
                      <time
                        aria-label="등록일"
                        dateTime={item.registered_at ?? undefined}
                        title={
                          item.registered_at
                            ? new Date(item.registered_at).toLocaleString(
                                'ko-KR',
                              )
                            : undefined
                        }
                      >
                        {item.registered_at
                          ? new Date(item.registered_at).toLocaleDateString(
                              'ko-KR',
                            )
                          : '—'}
                      </time>
                    </span>
                    <span className="row-action">
                      {item.folder ? <ChevronRight /> : <Eye />}
                    </span>
                  </>
                );
                return (
                  <li
                    key={item.id}
                    {...rowBindings(item)}
                    className={writable ? 'manageable' : undefined}
                  >
                    {entryButton(item, inside)}
                    {entryActions(item)}
                  </li>
                );
              })}
              {grid && writable && !query && filter === '전체' && (
                <li className="upload-tile">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => picker.current?.click()}
                  >
                    <span>
                      <Upload />
                    </span>
                    <strong>파일 추가</strong>
                    <small>클릭하거나 파일을 끌어 놓으세요</small>
                  </button>
                </li>
              )}
            </ul>
          </>
        ) : (
          <div className="empty">
            <span className="empty-icon">
              {query ? <Search /> : <FolderIcon />}
            </span>
            <h2>
              {query
                ? '검색 결과가 없습니다'
                : filter === '전체'
                  ? '폴더가 비어 있습니다'
                  : filter + ' 항목이 없습니다'}
            </h2>
            {query ? (
              <button onClick={() => setQuery('')}>검색어 지우기</button>
            ) : filter !== '전체' ? (
              <button onClick={() => setFilter('전체')}>전체 보기</button>
            ) : (
              writable && <p>파일을 여기에 끌어 놓거나 업로드하세요.</p>
            )}
          </div>
        )}
      </div>}
      {move && (
        <MoveConfirmation
          move={move}
          cancel={() => setMove(null)}
          moved={() => {
            setMove(null);
            void perform(async () => {
              setFolder(await read(current.id));
              setNotice(move.item.name + ' 항목을 이동했습니다.');
            });
          }}
        />
      )}
      {lookup && lookup !== 'evidence' && (
        <SpaceLookup
          mode={lookup}
          canPurge={canPurge}
          writable={writable}
          close={() => setLookup(null)}
          refreshKey={revision}
          manage={setManaged}
          preview={setPreview}
        />
      )}
      {context && <FileActions item={context.item} point={context.point} writable={writable}
        close={()=>setContext(null)} choose={action=>{
          const {item} = context;
          setContext(null);
          if(action==='question'){showQuestion(item.id);return;}
          if(action==='open'){
            if(item.folder) void navigate(item.id);
            else setPreview(item);
            return;
          }
          setInitialAction(action);
          if(action==='move')setMoveFrom(current.id);
          setManaged(item);
        }}/>}
      {managed && (
        <EntryTools
          item={managed}
          initialAction={initialAction}
          moveFrom={moveFrom}
          restore={lookup === 'trash'}
          close={() => {
            setManaged(null);
            setInitialAction(undefined);
            setMoveFrom(null);
          }}
          changed={() => {
            setMoveFrom(null);
            setManaged(null);
            setInitialAction(undefined);
            setRevision((n) => n + 1);
            void perform(async () => {
              try {
                setFolder(await read(current.id));
              } catch (e) {
                if ((e as { status?: number }).status !== 404) throw e;
                const root = await read(initial.current.id);
                setFolder(root);
                setTrail([root.current]);
              }
            });
          }}
        />
      )}
      {preview && (
        <FilePreview
          key={preview.id}
          file={preview}
          source={preview.source}
          writable={writable}
          canClassify={canClassify}
          onClassified={()=>void read(current.id).then(setFolder).catch(e=>setError(e.message))}
          onRestored={(version)=>{
            setPreview(null);
            setRevision(n=>n+1);
            setNotice(`v${version}으로 복원했습니다.`);
            const url = new URL(location.href);
            for (const k of ['file','segment','offset','length','revision']) url.searchParams.delete(k);
            history.replaceState(history.state,'',url);
            void read(current.id).then(setFolder).catch(e=>setError(e.message));
          }}
          close={() => {
            setPreview(null);
            const url = new URL(location.href);
            if (url.searchParams.has('file')) {
              for (const k of ['file', 'segment', 'offset', 'length', 'revision'])
                url.searchParams.delete(k);
              history.replaceState(history.state, '', url);
            }
          }}
        />
      )}
      {dragging && (
        <div className="drop">
          <Upload />
          <strong>이 폴더에 파일 업로드</strong>
          <small>{uploadHint}</small>
        </div>
      )}
      {writable && (
        <dialog ref={dialog} aria-labelledby="folder-title">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim()) return;
              void perform(async () => {
                await post('folders', {
                  parent: current.id,
                  name: name.trim(),
                });
                dialog.current?.close();
                setFolder(await read(current.id));
                setFilter('전체');
                setQuery('');
                setNotice('폴더를 만들었습니다.');
              });
            }}
          >
            <header>
              <h2 id="folder-title">새 폴더</h2>
              <button
                type="button"
                className="icon"
                aria-label="닫기"
                onClick={() => dialog.current?.close()}
              >
                <X />
              </button>
            </header>
            <label>
              폴더 이름
              <input
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <footer>
              <button type="button" onClick={() => dialog.current?.close()}>
                취소
              </button>
              <button className="primary" disabled={busy || !name.trim()}>
                만들기
              </button>
            </footer>
          </form>
        </dialog>
      )}
    </section>
  );
}
