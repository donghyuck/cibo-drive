import { useDriveLocale } from './drive-language';
import { LoadingStatus } from './loading-status';
import { OperationToast, type OperationNotice } from './operation-toast';
import { CatalogOptions, FileKeywords, keywordKey, useCatalogLabel, matchesCatalog, type CatalogType } from './catalog-fields';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode, type HTMLAttributes } from 'react';
import {
  Eye,
  Info,
  FolderInput,
  Ellipsis,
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
import { EntryTools, type DriveItem } from './entry-tools';
import { TrashPage } from './trash-page';
import { MoveConfirmation, type MoveRequest } from './move-confirmation';
import { EvidenceSearch, type EvidenceHit } from './evidence-search';
import { FirstQuestion } from './first-question';
import { FilePreview } from './file-preview';
import { api, post } from './drive-api';
import type { WorkspaceView } from './sidebar';
import { indexLabels } from './index-operations';
import workspaceArchive from './workspace-archive.webp';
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
    keywords?: string[] | null;
    project?:string|null;
    size: number | null;
    registered_at: string | null;
    location?: string[];
    parent_id?: string;
    knowledge_state?: keyof typeof indexLabels | null;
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
  mode,
  onMode,
  active,
  uploadLimit,
}: {
  initial: Folder;
  accountId: string;
  canPurge: boolean;
  canClassify:boolean;
  writable: boolean;
  mode: WorkspaceView;
  onMode: (mode: WorkspaceView) => void;
  active: boolean;
  uploadLimit?: number;
}) {
  const {label} = useDriveLocale();
  const [folder, setFolder] = useState(initial);
  useEffect(() => {
    if (uploadLimit !== undefined) setFolder(previous=>({...previous,uploadLimitMiB:uploadLimit}));
  },[uploadLimit]);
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
    (Pick<DriveItem, 'id' | 'name'> & { source?: EvidenceHit; replaced?: boolean; showInfo?: boolean }) | null
  >(null);
  const previewTrigger = useRef<HTMLElement | null>(null);
  function openPreview(file: NonNullable<typeof preview>) {
    previewTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreview(file);
  }
  const [searchScope,setSearchScope] = useState<'folder'|'space'>('folder');
  const [remote,setRemote] = useState<{query:string; items:Folder['entries']; error?:string}>();
  const [moveFrom, setMoveFrom] = useState<string | null>(null);
  const [context, setContext] = useState<{item:DriveItem;point:{x:number;y:number}}|null>(null);
  const [initialAction, setInitialAction] = useState<Exclude<FileAction,'open'|'question'>>();
  const [managed, setManaged] = useState<DriveItem | null>(null);
  const [revision, setRevision] = useState(0);
  const catalogLabel = useCatalogLabel();
  const [keyword,setKeyword] = useState("");
  const [selecting,setSelecting] = useState(false);
  const [selected,setSelected] = useState<string[]>([]);
  const [requesting,setRequesting] = useState(false);
  const [requested,setRequested] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('전체');
  const [descending, setDescending] = useState(false);
  const [grid, setGrid] = useState(() => {
    try { return localStorage.getItem('cibo-view') !== 'list'; }
    catch { return true; }
  });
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
  function chooseView(cards: boolean) {
    setGrid(cards);
    try {
      localStorage.setItem('cibo-view', cards ? 'grid' : 'list');
    } catch {}
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [progress,setProgress] = useState('');
  const [toast,setToast] = useState<OperationNotice | null>(null);
  const dismissToast = useCallback(()=>setToast(null),[]);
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
  const keywordFilter = keywordKey(keyword);
  const spaceQuery = mode === 'files' && active && searchScope === 'space' && (query.trim() || keywordFilter)
    ? new URLSearchParams({q:query.trim(),cards:'1',...(keywordFilter ? {keyword:keywordFilter} : {})}).toString()
    : '';
  useEffect(() => {
    if (!spaceQuery) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api('search?'+spaceQuery,{signal:controller.signal})
        .then(items => { if (!controller.signal.aborted) setRemote({query:spaceQuery,items}); })
        .catch(error => { if (!controller.signal.aborted) setRemote({query:spaceQuery,items:[],error:error.message}); });
    },180);
    return () => { clearTimeout(timer); controller.abort(); };
  },[spaceQuery,revision]);
  useLayoutEffect(() => {
    if (preview || !previewTrigger.current) return;
    if (active && previewTrigger.current.isConnected) previewTrigger.current.focus({preventScroll:true});
    previewTrigger.current = null;
  },[preview,active]);
  function closePreview() {
    setPreview(null);
    const url = new URL(location.href);
    if (url.searchParams.has('file')) {
      for (const key of ['file','segment','offset','length','revision']) url.searchParams.delete(key);
      history.replaceState(history.state,'',url);
    }
  }
  useEffect(() => { setPreview(null); }, [active,mode]);
  const current = folder.current;
  const folderHeading = useRef<HTMLHeadingElement>(null);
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
    setProgress('');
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
  useEffect(()=>{
    if (!requested.length || !canClassify) return;
    const controller = new AbortController();
    const ids = new URLSearchParams({ids:requested.join(',')});
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const status = await api('admin/catalog/reprocess?'+ids,{signal:controller.signal});
        if (controller.signal.aborted) return;
        if (status.pending) {
          timer = setTimeout(check,2000);
          return;
        }
        const updated = await api('folder?'+new URLSearchParams({id:folder.current.id}),{signal:controller.signal});
        if (controller.signal.aborted) return;
        setFolder(updated);
        setRequested([]);
        setRevision(n=>n+1);
        setToast({message:`자료 재처리 완료 ${status.completed}개 · 실패 ${status.failed}개 · 자료 없음 ${status.unavailable}개`});
      } catch (error) {
        if (controller.signal.aborted) return;
        setRequested([]);
        setError((error as Error).message);
      }
    }
    timer = setTimeout(check,2000);
    return ()=>{controller.abort(); clearTimeout(timer);};
  },[requested,canClassify,folder.current.id]);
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
      id !== (internalDrag.current.parent_id ?? current.id) &&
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
              id: item.parent_id ?? current.id,
              path: (item.location ?? trail.map(t=>t.name)).join(' / '),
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
          setProgress(file.name + ' 업로드 중…');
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
        if (count) {
          setToast({message:count + '개 파일을 업로드했습니다.'});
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
  const showWorkspaceImage = !current.parent_id && !spaceQuery;
  const selectionKey = JSON.stringify([current.id, mode, query, keywordFilter, searchScope, filter, catalogFilter, currentProject]);
  useEffect(()=>{
    setSelecting(false);
    setSelected([]);
  },[selectionKey]);
  const visible = (spaceQuery ? (remote?.query===spaceQuery ? remote.items : []) : folder.entries)
    .filter(item => (filter === '전체' || (filter === '폴더') === item.folder) && (Boolean(spaceQuery) || nameRank(item.name)<4) &&
      (!catalogFilter || (!item.folder && matchesCatalog(item.document_type,catalogFilter))) &&
      (!currentProject || item.project===currentProject) &&
      (!keywordFilter || item.keywords?.some(value=>keywordKey(value)===keywordFilter)))
    .sort((a, b) => {
      if (spaceQuery && sortKey==='name' && !descending) return 0;
      const relevance = spaceQuery ? 0 : nameRank(a.name)-nameRank(b.name);
      if (relevance) return relevance;
      if (a.folder !== b.folder) return Number(b.folder) - Number(a.folder);
      let order = 0;
      if (sortKey === 'date') order = (a.registered_at ?? '').localeCompare(b.registered_at ?? '');
      if (sortKey === 'size') order = (a.size ?? -1) - (b.size ?? -1);
      if (sortKey === 'format') order = fileType(a).localeCompare(fileType(b), 'ko');
      if (sortKey === 'category') order = catalogLabel(a.document_type).localeCompare(catalogLabel(b.document_type), 'ko');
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
      aria-description={!item.folder && item.keywords?.length ? '핵심 키워드 '+item.keywords.slice(0,3).join(', ') : undefined}
      onClick={() => item.folder ? navigate(item.id) : openPreview(item)}
    >{body}</button>;
  }
  function entryActions(item: Folder['entries'][number]) {
    return writable || !item.folder ? (
      <span className="item-menu">
        {selecting && !item.folder && <input className="catalog-select-file" type="checkbox" aria-label={item.name+' 재처리 선택'}
          checked={selected.includes(item.id)} disabled={requesting || selected.length>=30&&!selected.includes(item.id)}
          onChange={event=>setSelected(event.target.checked ? [...selected,item.id] : selected.filter(id=>id!==item.id))}/>}
        {!item.folder && <button className="icon file-info-trigger" aria-label={item.name+' 정보'} title="파일 정보"
          onClick={()=>openPreview({...item,showInfo:true})}><Info /></button>}
        {writable && !item.folder && (
          <button
            className="icon quick-move"
            aria-label={item.name + ' 폴더로 이동'}
            title="폴더로 이동"
            onClick={() => {
              setMoveFrom(item.parent_id ?? current.id);
              setManaged(item);
            }}
          >
            <FolderInput />
            <span>이동</span>
          </button>
        )}
        {writable && <button
          className="icon"
          aria-label={item.name + ' 관리'}
          title="항목 관리"
          onClick={() => setManaged(item)}
        >
          <Ellipsis />
        </button>}
      </span>
    ) : null;
  }
  return (
    <section
      className="workspace"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (mode === 'files' && writable && !busy) setDragging(true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (mode === 'files') upload(Array.from(e.dataTransfer.files));
      }}
      onDragLeave={(e) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          setDragging(false);
      }}
    >
      <div className="workspace-flow" inert={!!preview && active}>
      <div hidden={mode !== 'evidence'}>
        <EvidenceSearch active={active && mode === 'evidence'} initialDocumentType={catalogFilter}
          initialProject={currentProject} open={hit=>openPreview({id:hit.fileId,name:hit.name,source:hit})}/>
      </div>
      <div hidden={mode !== 'files'}>
      <div className="content">
        <header className={showWorkspaceImage ? 'folder-top folder-top-illustrated' : 'folder-top'}>
        {showWorkspaceImage && <img className="folder-top-art" src={workspaceArchive.src}
          width={workspaceArchive.width} height={workspaceArchive.height} alt="" />}
        <nav className="crumbs" aria-label={label('폴더 경로','Folder path')}>
          <button
            className="path-shortcut"
            disabled={busy || !current.parent_id}
            onClick={() => navigate(initial.current.id)}
            {...dropTarget(initial.current.id, trail[0].name)}
          >
            <Home />
            {label('최상위로','Go to root')}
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
            <ArrowUp />{label('한 단계 위로','Go up one level')}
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
                <h1 ref={folderHeading} tabIndex={-1}>{current.name}</h1>
                <p>
                  {label('폴더','Folders')} {folder.entries.filter((i) => i.folder).length}
                  {label('개','')} <span>·</span> {label('파일','Files')}{' '}
                  {folder.entries.filter((i) => !i.folder).length}{label('개','')}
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
                    <FolderPlus />{label('새 폴더','New folder')}
                  </button>
                  <input
                    hidden
                    ref={picker}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.txt,.md,.epub"
                    aria-label={label('업로드할 파일','Files to upload')}
                    aria-describedby="upload-hint"
                    onChange={(e) => {
                      upload(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
        </header>
        {writable && <div className="upload-zone" data-dragging={dragging || undefined}>
          <Upload aria-hidden /><span>{label('이곳에 파일 놓기','Drop files here')}</span>
          <button className="primary" type="button" aria-describedby="upload-hint" disabled={busy} onClick={()=>picker.current?.click()}>{label('파일 선택','Choose files')}</button>
          <small id="upload-hint">{uploadHint}</small>
        </div>}
        <div className="tools">
          <div className="file-search-controls">
            <select className="form-select" aria-label={label('파일 검색 범위','File search scope')} value={searchScope} onChange={event=>setSearchScope(event.currentTarget.value === 'space'?'space':'folder')}>
              <option value="folder">{label('현재 폴더','Current folder')}</option><option value="space">{label('팀 전체','Entire workspace')}</option>
            </select>
            <input type="search" aria-label={label('파일명 검색','Search filenames')} placeholder={label('파일명 검색','Search filenames')} maxLength={200}
              value={query} onChange={event=>{setRemote(undefined);setQuery(event.currentTarget.value);}} />
          </div>
          <div className="filters" aria-label={label('항목 종류','Item type')}>
            {([['전체','All'],['폴더','Folders'],['파일','Files']] as const).map(([f,english]) => (
              <button
                key={f}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {label(f,english)}
              </button>
            ))}
          </div>
          <div className="catalog-filters">
            <input aria-label={label('핵심 키워드','Keywords')} placeholder={label('핵심 키워드','Keywords')} value={keyword} maxLength={48} onChange={event=>setKeyword(event.target.value)}/>
            <select className="form-select" aria-label={label('자료 유형','Document type')} value={catalogFilter} onChange={e=>setCatalogFilter(e.target.value)}>
              <option value="">{label('모든 자료 유형','All document types')}</option><CatalogOptions/>
            </select>
            {projects.length>0 && <select className="form-select" aria-label={label('프로젝트 필터','Project filter')} value={currentProject} onChange={e=>setProjectFilter(e.target.value)}>
              <option value="">{label('모든 프로젝트','All projects')}</option>{projects.map(project=><option key={project}>{project}</option>)}
            </select>}
          </div>
          {canClassify && <div className="catalog-reprocess">
            <button type="button" aria-pressed={selecting} disabled={requesting || requested.length>0} onClick={()=>{
              setSelecting(!selecting);
              setSelected([]);
            }}>{selecting ? '선택 취소' : '자료 재처리 선택'}</button>
            {requested.length>0 && <LoadingStatus>{requested.length}개 문서 재처리 중…</LoadingStatus>}
            {selecting && <button type="button" disabled={!selected.length || requesting} onClick={async ()=>{
              setRequesting(true);
              try {
                const result = await post('admin/catalog/reprocess',{fileIds:selected});
                setToast({message:`재처리 요청 ${result.queued.length}개 · 처리할 본문 없음 ${result.unavailable.length}개`});
                setSelected([]);
                setSelecting(false);
                setRequested(result.queued);
              } catch (error) { setError((error as Error).message); }
              finally { setRequesting(false); }
            }}>선택한 {selected.length}개 재처리</button>}
          </div>}
          <div className="display">
            <label className="file-sort-label">
              <select className="form-select" aria-label={label('정렬 기준','Sort by')} value={sortKey} onChange={event => setSort(event.target.value as FileSortKey)}>
                <option value="name">{label('이름순','Name')}</option><option value="date">{label('등록일순','Date added')}</option><option value="size">{label('크기순','Size')}</option>
                <option value="format">{label('형식순','Format')}</option><option value="category">{label('자료 유형순','Document type')}</option><option value="project">{label('프로젝트순','Project')}</option>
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
                aria-label={label('목록 보기','List view')}
                aria-pressed={!grid}
                onClick={() => chooseView(false)}
              >
                <List />
              </button>
              <button
                aria-label={label('격자 보기','Grid view')}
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
        {busy && <LoadingStatus>{progress || '파일을 처리하는 중…'}</LoadingStatus>}
        {spaceQuery && remote?.query !== spaceQuery ? <LoadingStatus>파일을 찾고 있습니다…</LoadingStatus>
          : spaceQuery && remote?.error ? <p role="alert">{remote.error}</p>
          : visible.length > 0 ? !grid && desktopList ? (
          <FileTable rows={visible} sortKey={sortKey} descending={descending} writable={writable}
            selecting={selecting} sort={setSort} rowProps={rowBindings} open={entryButton} actions={entryActions} />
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
                          onError={event=>{event.currentTarget.hidden=true;}}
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
                      {!item.folder && <FileKeywords keywords={item.keywords} />}
                      {item.folder && item.file_count !== undefined && (
                        <small className="folder-count">
                          {item.file_count === 0
                            ? '파일 없음'
                            : `하위 포함 파일 ${item.file_count}개`}
                        </small>
                      )}
                    </span>
                    <span className="kind">{type}
                      {grid && !item.folder && <> · {fileSize(item.size)}</>}
                      {item.knowledge_state && grid && <small className="file-state" data-state={item.knowledge_state}>{indexLabels[item.knowledge_state]}</small>}
                    </span>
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
                if (grid) return <li key={item.id} {...rowBindings(item)} className="file-grid-card">
                  {entryButton(item,inside)}
                  <footer className="file-grid-footer">
                    <span>{item.registered_at ? '등록 '+new Date(item.registered_at).toLocaleDateString('ko-KR') : item.folder ? '폴더' : '등록일 없음'}</span>
                    {entryActions(item)}
                  </footer>
                </li>;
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
      </div>
      </div>
      </div>
      {mode === 'trash' && active && (
        <TrashPage canPurge={canPurge} writable={writable} refreshKey={revision}
          restore={setManaged}
          onPurged={()=>setToast({message:'휴지통에서 삭제했습니다. 원본과 버전의 저장소 정리를 요청했습니다.'})}
          onBack={()=>{
            onMode('files');
            requestAnimationFrame(()=>folderHeading.current?.focus());
          }} />
      )}
      {move && (
        <MoveConfirmation
          move={move}
          cancel={() => setMove(null)}
          moved={() => {
            setMove(null);
            void perform(async () => {
              setFolder(await read(current.id));
              setToast({message:move.item.name + ' 항목을 이동했습니다.'});
            });
          }}
        />
      )}
      {context && <FileActions item={context.item} point={context.point} writable={writable}
        close={()=>setContext(null)} choose={action=>{
          const {item} = context;
          setContext(null);
          if(action==='question'){showQuestion(item.id);return;}
          if(action==='open'){
            if(item.folder) void navigate(item.id);
            else openPreview(item);
            return;
          }
          setInitialAction(action);
          if(action==='move')setMoveFrom(item.parent_id ?? current.id);
          setManaged(item);
        }}/>}
      {managed && (
        <EntryTools
          item={managed}
          initialAction={initialAction}
          moveFrom={moveFrom}
          restore={mode === 'trash'}
          close={() => {
            setManaged(null);
            setInitialAction(undefined);
            setMoveFrom(null);
          }}
          changed={action => {
            const messages = {rename:'이름을 변경했습니다.',move:'이동했습니다.',trash:'휴지통으로 옮겼습니다.',restore:'복원했습니다.'};
            setToast({message:messages[action]});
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
      {preview && active && (
        <FilePreview
          key={preview.id}
          file={preview}
          accountId={accountId}
          returnToSearch={mode==='evidence'}
          source={preview.source}
          writable={writable}
          canClassify={canClassify}
          onClassified={()=>{setRevision(n=>n+1); void read(current.id).then(setFolder).catch(e=>setError(e.message));}}
          onRestored={(version)=>{
            closePreview();
            setRevision(n=>n+1);
            setToast({message:`v${version}으로 복원했습니다.`});
            void read(current.id).then(setFolder).catch(e=>setError(e.message));
          }}
          close={closePreview}
        />
      )}
      {dragging && (
        <div className="drop">
          <Upload />
          <strong>이 폴더에 파일 업로드</strong>
          <small>{uploadHint}</small>
        </div>
      )}
      <OperationToast notice={toast} onDismiss={dismissToast} />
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
                setToast({message:'폴더를 만들었습니다.'});
              });
            }}
          >
            <header>
              <h2 id="folder-title">{label('새 폴더','New folder')}</h2>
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
