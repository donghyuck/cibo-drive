import {DetailNavigation, PagedRows} from './list-controls';
import {Dropdown} from './ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from './drive-language';
import {DriveCopy} from './drive-copy';
import {RepositoryFileImport} from './repository-file-import';
import {DriveLabelScope,LabelButton,LabelMarks,CurrentLabels} from './drive-labels';
import {SvnFileCommit,SvnListing,SvnOnlyLabel,SvnRemoteEntry,SvnItemPull,SvnScope,SvnBar,SvnMark} from './svn-commit';
import { NotebookText } from 'lucide-react';
import {TeamDocumentDetails} from './team-document-details';
import {TeamDrivePicker} from './team-drive-picker';
import {PathPicker} from './path-picker';
import {useAnchoredPopover} from './anchored-popover';
import {TeamSelectionActions} from './team-selection-actions';
import { DocumentArt } from './document-art';
import {CloseButton} from './workspace-buttons';
import {UploadProgressButton,type UploadState} from './upload-progress-button';
import type { StorageRoot, RootPermissions } from './storage-settings';
import { ListFileInformation, listFileInfoId } from './file-information';
import { ContentSkeleton } from './content-skeleton';
import { KeywordExplorer } from './keyword-explorer';
import { LoadingStatus } from './loading-status';
import { BibliographyBatch } from './bibliography-batch';
import { OperationNoticeContext } from './operation-toast';
import { CatalogOptions, CatalogTypes, FileKeywords, keywordKey, useCatalogLabel, matchesCatalog, type CatalogType } from './catalog-fields';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode, type HTMLAttributes } from 'react';
import {
  Eye,
  Info,
  FolderInput, Link2,
  Ellipsis,
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  Home,
  ArrowUp,
  Search,
  Upload,
} from 'lucide-react';
import { FileActions, type FileAction } from './file-actions';
import { TeamShareDialog } from './team-share-dialog';
import { EntryTools, type DriveItem } from './entry-tools';
import { TrashPage } from './trash-page';
import { MoveConfirmation, type MoveRequest } from './move-confirmation';
import { EvidenceSearch, type EvidenceHit } from './evidence-search';
import { EmptyTeamFolder, ImportRepositoryDialog } from './empty-team-folder';
import { FirstQuestion } from './first-question';
import {recordRecentDocument,recentDocuments,type RecentFileState} from './recent-documents';
import { FilePreview } from './file-preview';
import { api, post, uploadFile, filePreviewUrl } from './drive-api';
import {uploadBatch, type UploadStep} from './upload-batch';
import { UploadFeedback, type UploadFailure } from './upload-feedback';
import type { WorkspaceView } from './sidebar';
import { indexLabels } from './index-operations';
import {DriveHeader,DriveDisplay,DriveTypes,DriveSearch,type DriveTab} from './drive-header';
import { FileTable, fileSize, fileType, type FileSortKey } from './file-table';


export type FolderPath = {location?: string[]; ancestor_ids?: string[]};

function folderAncestors(path?: FolderPath): Folder['current'][] | undefined {
  const names = path?.location;
  const ids = path?.ancestor_ids;
  if (!ids?.length || !names || ids.length !== names.length) return;
  return ids.map((id, index) => ({id, name:names[index], parent_id:ids[index-1] ?? null}));
}

export type FolderSvnSummary = {push?:{create:boolean;update:boolean;delete:boolean};canDisconnect?:boolean;repository:string;address?:string;path:string;create:boolean;update:boolean;delete:boolean};
export type Folder = FolderPath & {
  permissions?:RootPermissions;
  uploadLimitMiB: number;
  current: { id: string; name: string; parent_id: string | null; svnAncestor?:{id:string;name:string;prefix:string;svn:FolderSvnSummary}; svn?:FolderSvnSummary };
  entries: {
    labelIds?:string[];
    id: string;
    name: string;
    folder: boolean;
    file_count?: number;
    svnOnly?:string;
    svn?: FolderSvnSummary;
    document_type?:CatalogType;
    note_count?:number;
    note_match?: {id:string;title:string;snippet:string}|null;
    keywords?: string[] | null;
    project?:string|null;
    size: number | null;
    registered_at: string | null;
    location?: string[];
    ancestor_ids?: string[];
    parent_id?: string;
    knowledge_state?: keyof typeof indexLabels | null;
    thumbnail?: {
      image: boolean;
      excerpt: string | null;
      pending: boolean;
    } | null;
  }[];
};
import {designPreview,markRecent,recentIds,locations} from '../design-preview/locations';
export function FileBrowser({
  previewScope,searchFolder,personalPreview,connectionTrigger,
  initial, recentScope,
  accountId,
  canPurge,
  canClassify,
  writable: teamWritable,
  mode,
  onMode,
  onSelectRoot,
  onRootChange,
  roots,
  active,
  uploadLimit,
}: {
  personalPreview?:boolean;
  connectionTrigger?:ReactNode;
  recentScope?:string;
  previewScope?:string; searchFolder?:(id:string)=>void;
  initial: Folder;
  accountId: string;
  canPurge: boolean;
  canClassify:boolean;
  writable: boolean;
  mode: WorkspaceView;
  onMode: (mode: WorkspaceView) => void;
  onSelectRoot: (rootId: string) => void;
  onRootChange: (rootId: string) => void;
  roots: StorageRoot[];
  active: boolean;
  uploadLimit?: number;
}) {
  const {t:localizedUi}=useUiLocale();

  const {label} = useDriveLocale();
  const [folder, setFolder] = useState(initial);
  const createAllowed=teamWritable && (folder.permissions?.create??true);
  const updateAllowed=teamWritable && (folder.permissions?.update??true);
  const deleteAllowed=teamWritable && (folder.permissions?.delete??true);
  const writable=createAllowed||updateAllowed||deleteAllowed;
  const permissionsFor=(item:DriveItem)=>roots.find(root=>root.id===item.ancestor_ids?.[0])?.permissions??folder.permissions;
  const allowItem=(item:DriveItem,operation:'create'|'update'|'delete')=>teamWritable&&(permissionsFor(item)?.[operation]??true);
  useEffect(() => {
    if (uploadLimit !== undefined) setFolder(previous=>({...previous,uploadLimitMiB:uploadLimit}));
  },[uploadLimit]);
  const [questionFile,setQuestionFile] = useState('');
  const [copyParent,setCopyParent]=useState('');
  const [fileImport,setFileImport]=useState<string|null>(null);
  const [importParent,setImportParent]=useState<string|null>(null);
  const [questionReveal,setQuestionReveal] = useState(0);
  const guideKey = 'cibo.first-question.'+accountId+'.'+initial.current.id;
  useEffect(()=>{
    try {setQuestionFile(sessionStorage.getItem(guideKey) ?? '');} catch {}
  },[guideKey]);
  function showQuestion(id:string, reveal = false) {
    setQuestionFile(id);
    if (reveal) setQuestionReveal(value=>value+1);
    else setQuestionReveal(0);
    try {if(id) sessionStorage.setItem(guideKey,id); else sessionStorage.removeItem(guideKey);} catch {}
  }
  const uploadSize=fileSize(folder.uploadLimitMiB*1024**2);
  const uploadHint = label(`파일당 최대 약 ${uploadSize}`,`Up to approx. ${uploadSize} per file`)+' · PDF, DOCX, PPTX, XLSX, XLSM, CSV, HWPX, TXT, MD, EPUB';
  const [savedTrail, setTrail] = useState(() => [...(folderAncestors(initial) ?? []), initial.current]);
  function withRootName(part: Folder['current']) {
    const name = roots.find(root => root.id === part.id)?.folderName;
    return name && name !== part.name ? { ...part, name } : part;
  }
  const trail = savedTrail.map(withRootName);
  const [preview, setPreview] = useState<
    (Pick<DriveItem, 'id' | 'name'> & { source?: EvidenceHit; replaced?: boolean }) | null
  >(null);
  const [fileInformation,setFileInformation] = useState<{file:Pick<DriveItem,'id'|'name'>;anchor:HTMLButtonElement} | null>(null);
  const previewTrigger = useRef<HTMLElement | null>(null);
  const [previewDetails,setPreviewDetails]=useState(false);
  function openPreview(file: NonNullable<typeof preview>) {
    setPreviewDetails(Boolean(fileInformation));
    setFileInformation(null);
    previewTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if(designPreview)markRecent(file.id);
    else if(recentScope) {
      const item=visible.find(entry=>entry.id===file.id);
      recordRecentDocument(recentScope,{
        id:file.id,name:file.name,path:item?.location ?? trail.map(part=>part.name),
        size:item?.size,registered_at:item?.registered_at,hasThumbnail:item?.thumbnail?.image,
      });
    }
    setPreview(file);
  }
  const filterPanelId = useId();
  const [filtersOpen,setFiltersOpen] = useState(false);
  const [searchScope,setSearchScope] = useState<'folder'|'space'>('folder');
  const [remote,setRemote] = useState<{query:string; items:Folder['entries']; error?:string}>();
  const [moveFrom, setMoveFrom] = useState<string | null>(null);
  const [sharing,setSharing]=useState<Pick<DriveItem,'id'|'name'> | null>(null);
  const [context, setContext] = useState<{item:DriveItem;point:{x:number;y:number}}|null>(null);
  const [initialAction, setInitialAction] = useState<Exclude<FileAction,'open'|'question'>>();
  const [managed, setManaged] = useState<DriveItem | null>(null);
  const [revision, setRevision] = useState(0);
  const catalogLabel = useCatalogLabel();
  const [driveKeyword,setDriveKeyword] = useState('');
  const [explorerKeyword,setExplorerKeyword] = useState('');
  const [topicPair,setTopicPair] = useState<{scope:string;label:string}>();
  const [topicScope,setTopicScope] = useState<'folder'|'space'>('folder');
  const [keywordRoot,setKeywordRoot]=useState('');
  const previewLocations=designPreview?locations():[];
  const keywordView = mode === 'keywords';
  const keyword = keywordView ? explorerKeyword : driveKeyword;
  const selectTopic = (label:string)=>{setTopicPair(undefined);setExplorerKeyword(label);};
  const setKeyword = keywordView ? selectTopic : setDriveKeyword;
  const teamFolder = mode==='files' && !personalPreview;
  const teamView = teamFolder || keywordView;
  const [tab,setTab]=useState<DriveTab>('files');
  const recent=teamFolder&&tab==='recent';
  const [recentFormat,setRecentFormat]=useState('');
  const [recentSorted,setRecentSorted]=useState(false);
  const [recentState,setRecentState]=useState<{key:string;files:Folder['entries'];error?:string}>();
  const recentKey=JSON.stringify([folder.current.id,revision,recentScope]);
  useEffect(()=>{
    if(!recent||!active){setRecentState(undefined);return;}
    const controller=new AbortController(),signal=controller.signal;
    const ids=designPreview?recentIds():recentScope?recentDocuments(recentScope).map(x=>x.id):[];
    async function readRecent(){
      if(!ids.length)return [];
      if(designPreview)return ids.flatMap(id=>folder.entries.filter(f=>f.id===id&&!f.folder));
      const states:RecentFileState[]=await api('recent-files?'+new URLSearchParams({ids:ids.join(',')}),{signal});
      return ids.flatMap(id=>{
        const f=states.find(x=>x.id===id);
        if(f?.status!=='available'||!f.ancestor_ids.includes(folder.current.id))return [];
        const entry=folder.entries.find(x=>x.id===f.id);
        return [{...entry,...f,folder:false}];
      });
    }
    void readRecent().then(files=>{if(!signal.aborted)setRecentState({key:recentKey,files})})
      .catch(e=>{if(!signal.aborted)setRecentState({key:recentKey,files:[],error:e.message})});
    return ()=>controller.abort();
  },[active,recent,recentKey,folder,recentScope]);
  const uploadAllowed = createAllowed && !roots.find(root=>root.id===trail[0]?.id)?.writesPaused;
  const [details,setDetails]=useState(false);
  const [detailsTab,setDetailsTab]=useState<'info'|'notes'>('info');
  const [inspectedId,setInspectedId]=useState<string>();
  const moreActions=useAnchoredPopover('end');
  const [selecting,setSelecting] = useState(false);
  const [selected,setSelected] = useState<string[]>([]);
  const [requesting,setRequesting] = useState(false);
  const [showBatch,setShowBatch] = useState(false);
  const [requested,setRequested] = useState<string[]>([]);
  async function enqueueCatalog(fileIds: string[]) {
    setRequesting(true);
    try {
      const result = await post('admin/catalog/reprocess',{fileIds});
      notify({message:`재처리 요청 ${result.queued.length}개 · 처리할 본문 없음 ${result.unavailable.length}개`});
      setSelected([]);
      setSelecting(false);
      setRequested(result.queued);
    } finally {
      setRequesting(false);
    }
  }

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('전체');
  const [descending, setDescending] = useState(false);
  const [grid, setGrid] = useState(() => {
    try {
      const savedView = localStorage.getItem('cibo-view');
      if (savedView==='grid' || savedView==='list') return savedView==='grid';
      return !window.matchMedia('(max-width: 760px)').matches;
    } catch { return true; }
  });
  const [sortKey, setSortKey] = useState<FileSortKey>('name');
  const [desktopList, setDesktopList] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(teamView ? '(min-width: 761px)' : '(min-width: 900px)');
    const update = () => setDesktopList(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, [teamView]);
  function setSort(key: FileSortKey) {
    setRecentSorted(true);
    setDescending(key === sortKey ? !descending : key === 'date' || key === 'size');
    setSortKey(key);
  }
  function chooseView(cards: boolean) {
    setGrid(cards);
    try {
      localStorage.setItem('cibo-view', cards ? 'grid' : 'list');
    } catch {}
  }
  const [uploadStep,setUploadStep]=useState<UploadStep>();
  const [uploadState,setUploadState]=useState<UploadState>('idle');
  const [failedUpload,setFailedUpload]=useState<(UploadFailure & {parent: string})|null>(null);
  useEffect(() => {
    if (uploadState !== 'done') return;
    const reset = setTimeout(() => setUploadState('idle'), 2000);
    return () => clearTimeout(reset);
  }, [uploadState]);
  const [uploadPercent,setUploadPercent]=useState<number>();
  const [busy, setBusy] = useState(false);
  const [pendingTrail,setPendingTrail] = useState<Folder['current'][] | null>(null);
  const folderLoading = pendingTrail !== null;
  const shownTrail = pendingTrail?.map(withRootName) ?? trail;
  const shownFolder = shownTrail.at(-1)!;
  const [error, setError] = useState('');
  const [progress,setProgress] = useState('');
  const notify = useContext(OperationNoticeContext);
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
    if (!['segment', 'offset', 'length', 'revision'].some(key => query.has(key))) {
      void api('files/' + id + '/info', {signal:c.signal}).then(data => {
        if (!c.signal.aborted) setPreview({id, name:data.name});
      }).catch(error => {
        if (!c.signal.aborted) setError(error.message);
      });
      return () => c.abort();
    }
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
  const filenameQuery = keywordView ? '' : query.trim();
  const scopedFolder = keywordView && designPreview ? keywordRoot || undefined
    : (keywordView ? topicScope : searchScope) === 'folder' ? folder.current.id : undefined;
  const pairScope=JSON.stringify([scopedFolder,keywordFilter]);
  const relatedTopic=keywordView && topicPair?.scope===pairScope ? topicPair.label : '';
  const relatedKey=keywordKey(relatedTopic);
  const shownTopic=relatedTopic ? keyword+' + '+relatedTopic : keyword;
  const searchQuery = active && !recent && (mode === 'files' || keywordView) && (filenameQuery || keywordFilter)
    ? new URLSearchParams({
      q:filenameQuery,cards:'1',folders:'1',
      ...(keywordView ? {topics:'1'} : {}),
      ...(relatedKey ? {related:relatedKey} : {}),
      ...(scopedFolder ? {folderId:scopedFolder} : {}),
      ...(keywordFilter ? {keyword:keywordFilter} : {}),
    }).toString()
    : '';
  useEffect(() => {
    if (!searchQuery) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api('search?'+searchQuery,{signal:controller.signal})
        .then(items => { if (!controller.signal.aborted) setRemote({query:searchQuery,items}); })
        .catch(error => { if (!controller.signal.aborted) setRemote({query:searchQuery,items:[],error:error.message}); });
    },180);
    return () => { clearTimeout(timer); controller.abort(); };
  },[searchQuery,revision]);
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
  const current = withRootName(folder.current);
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
        notify({tone:status.failed?'warning':'success',message:`자료 재처리 완료 ${status.completed}개 · 실패 ${status.failed}개 · 자료 없음 ${status.unavailable}개`});
      } catch (error) {
        if (controller.signal.aborted) return;
        setRequested([]);
        setError((error as Error).message);
      }
    }
    timer = setTimeout(check,2000);
    return ()=>{controller.abort(); clearTimeout(timer);};
  },[requested,canClassify,folder.current.id]);
  function navigate(id: string, result?: FolderPath & {name:string}) {
    setTab('files');
    void perform(async () => {
      const knownIndex = savedTrail.findIndex(part=>part.id===id);
      const ancestors = knownIndex >= 0 ? savedTrail.slice(0,knownIndex) : folderAncestors(result) ?? savedTrail;
      const destination = knownIndex >= 0 ? savedTrail[knownIndex] : result ?? folder.entries.find(item=>item.id===id && item.folder);
      setPendingTrail(destination ? [...ancestors,{id,name:destination.name,parent_id:ancestors.at(-1)?.id ?? null}] : savedTrail);
      try {
        const next = await read(id);
        setFolder(next);
        const nextTrail = [...(folderAncestors(next) ?? ancestors),next.current];
        setTrail(nextTrail);
        onRootChange(nextTrail[0].id);
        setQuery('');
        setKeyword('');
        setProjectFilter('');
        setFilter('전체');
      } finally {
        setPendingTrail(null);
      }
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
  function upload(files: File[], parent = current.id, target = trail.map(part => part.name).join(' / ') || current.name) {
    if (!files.length || pending.current || !writable) return;
    if (!uploadAllowed) { setError('이 저장소의 쓰기가 일시 중지되었습니다.');return; }
    setFailedUpload(null);
    setUploadStep(undefined);
    setUploadState('pending');
    void perform(async () => {
      let completed = 0;
      try {
        const {limitMiB} = await api('upload-policy');
        setFolder(previous => ({...previous, uploadLimitMiB:limitMiB}));
        const issues = await uploadBatch(files, step => {
          setUploadStep(step);
          setUploadPercent(undefined);
        }, async file => {
          if (file.size > limitMiB * 1024 * 1024)
            throw new Error(label(`파일당 최대 약 ${fileSize(limitMiB*1024**2)}까지 업로드할 수 있습니다.`, `Files can be up to approx. ${fileSize(limitMiB*1024**2)}.`));
          const params = new URLSearchParams({parent, name:file.name});
          const uploaded = await uploadFile('files?' + params, file, setUploadPercent);
          completed++;
          if (files.length === 1 && uploaded?.id) showQuestion(uploaded.id);
        });
        if (issues.length) setFailedUpload({issues, parent, target});
        setUploadState(issues.length ? 'failed' : 'done');
      } catch (error) {
        setUploadState('failed');
        setFailedUpload({issues:files.map(file=>({file,message:(error as Error).message})), parent, target});
      } finally {
        setUploadPercent(undefined);
        if (completed) {
          notify({message:label(`${completed}개 파일을 업로드했습니다.`, `Uploaded ${completed} file(s).`)});
          setQuery('');
          setFilter('전체');
          setRevision(n=>n+1);
          if (current.id === parent) {
            const updated = await read(parent);
            setFolder(previous => previous.current.id === parent ? updated : previous);
          }
        }
      }
    });
  }
  const [selectedCatalogType,setCatalogFilter] = useState('');
  const catalogTypes = useContext(CatalogTypes);
  const catalogFilter = catalogTypes.some(type=>type.id===selectedCatalogType && type.active) ? selectedCatalogType : '';
  const [projectFilter,setProjectFilter] = useState('');
  function changeTab(next:DriveTab){
    setTab(next);setRecentSorted(false);setRecentFormat('');setFilter('전체');setQuery('');setDriveKeyword('');
    setSearchScope('folder');setFiltersOpen(false);setCatalogFilter('');setProjectFilter('');setDetails(false);setSelected([]);
  }
  const recentFiles=recentState?.key===recentKey?recentState.files:[];
  const results = recent ? recentFiles.filter(f=>(!recentFormat||fileType(f)===recentFormat)&&f.name.normalize('NFC').toLowerCase().includes(filenameQuery.normalize('NFC').toLowerCase())) : searchQuery ? (remote?.query===searchQuery ? remote.items : []) : folder.entries;
  const projects = [...new Set(results.flatMap(item=>item.project?[item.project]:[]))].sort();
  const currentProject = projectFilter;
  const appliedFilterCount = Number(searchScope==='space') + Number(filter!=='전체') +
    Number(!!keywordFilter) + Number(!!catalogFilter) + Number(!!currentProject);
  const effectiveFilter = keywordView ? '전체' : filter;
  const showWorkspaceImage = !keywordView && (teamFolder || folderLoading || !searchQuery) && (!personalPreview || !shownFolder.parent_id);
  const selectionKey = JSON.stringify([current.id,mode,recent,recentFormat,filenameQuery,keywordFilter,relatedKey,scopedFolder,searchScope,filter,catalogFilter,currentProject]);
  useEffect(()=>{setFileInformation(null);},[selectionKey,active,grid,desktopList]);
  useEffect(()=>{setInspectedId(undefined);setDetailsTab('info');},[selectionKey,active]);
  useEffect(()=>{
    setSelecting(false);
    setSelected([]);
  },[selectionKey]);
  type ListedEntry=Folder['entries'][number];
  const acceptEntry=(item:ListedEntry)=>(effectiveFilter === '전체' || (effectiveFilter === '폴더') === item.folder) &&
      (keywordView || ((!catalogFilter || (!item.folder && matchesCatalog(item.document_type,catalogFilter))) &&
        (!currentProject || item.project===currentProject)));
  const compareEntries=(a:ListedEntry,b:ListedEntry)=>{
      if (recent&&!recentSorted)return 0;
      if (searchQuery && !keywordView && sortKey==='name' && !descending) return 0;
      if (a.folder !== b.folder) return Number(b.folder) - Number(a.folder);
      let order = 0;
      if (sortKey === 'date') order = (a.registered_at ?? '').localeCompare(b.registered_at ?? '');
      if (sortKey === 'size') order = (a.size ?? -1) - (b.size ?? -1);
      if (sortKey === 'format') order = fileType(a).localeCompare(fileType(b), 'ko');
      if (sortKey === 'category') order = catalogLabel(a.document_type).localeCompare(catalogLabel(b.document_type), 'ko');
      if (sortKey === 'project') order = (a.project ?? '').localeCompare(b.project ?? '', 'ko');
      return (descending ? -1 : 1) * (order || a.name.localeCompare(b.name, 'ko', {numeric:true}));
    };
  const visible = (keywordView && !searchQuery ? [] : results).filter(acceptEntry).sort(compareEntries);
  const detailRows=visible.filter(item=>!item.svnOnly);
  const detailIndex=detailRows.findIndex(item=>item.id===inspectedId);
  const chosen=visible.filter(item=>selected.includes(item.id));
  function noteCount(item:Folder['entries'][number]) {
    return item.note_count ?? 0;
  }
  function updateNoteCount(id:string,count:number) {
    const update=(entries:Folder['entries'])=>entries.map(item=>item.id===id?{...item,note_count:count}:item);
    setFolder(previous=>({...previous,entries:update(previous.entries)}));
    setRemote(previous=>previous && {...previous,items:update(previous.items)});
    if(searchQuery)setRevision(previous=>previous+1);
  }
  function inspect(item:DriveItem,tab:'info'|'notes'='info') {
    setInspectedId(item.id);
    setDetailsTab(tab);
    setDetails(true);
  }
  function noteAction(item:Folder['entries'][number]) {
    if(item.folder)return <SvnItemPull item={item}/>;
    const count=noteCount(item);
    return teamView && !item.folder && count>0 ? <button type="button" className="file-note-button"
      aria-label={item.name+localizedUi("ui.document-notes-3")+count+localizedUi("ui.items-open")} title={localizedUi("ui.document-notes-4")+count+localizedUi("ui.items-2")}
      onClick={()=>inspect(item,'notes')}><NotebookText size={18} strokeWidth={1.75} aria-hidden/></button> : null;
  }
  function rowBindings(item: Folder['entries'][number]): HTMLAttributes<HTMLElement> {
    if(item.svnOnly)return {'data-svn-only':'true'} as HTMLAttributes<HTMLElement>;
    return {
      ...{ 'data-inspected': details && inspectedId===item.id || undefined,
        'data-selected': context?.item.id === item.id || undefined,
        'data-catalog-selected': (teamView || selecting) && selected.includes(item.id) || undefined },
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
    if(item.svnOnly)return <SvnRemoteEntry item={item}>{body}</SvnRemoteEntry>;
    return <><button
      draggable={writable && !busy}
      onDragStart={(event) => dragStart(event, item)}
      onDragEnd={endDrag}
      disabled={item.folder && busy}
      aria-label={item.folder ? (item.location?.length ? item.name : undefined) : item.name + localizedUi("ui.preview-2")}
      aria-description={item.svn ? label('SVN 연결 폴더','SVN-linked folder') : !teamView && !item.folder && item.keywords?.length ? '핵심 키워드 '+item.keywords.slice(0,3).join(', ') : undefined}
      onClick={() => {
        if(item.folder) navigate(item.id,item);
        else if(teamView && details) inspect(item);
        else openPreview(item);
      }}
    >{body}</button>{!grid&&!item.folder&&!searchQuery&&<SvnFileCommit items={[item]} row/>}</>;
  }
  function selectionControl(item: Folder['entries'][number]) {
    if (item.svnOnly || !teamView && item.folder) return null;
    const checked = selected.includes(item.id);
    return <input className="catalog-select-file" type="checkbox" aria-label={item.name+(teamView?localizedUi("ui.select-3"):localizedUi("ui.select-for-reprocessing"))}
      checked={checked} disabled={requesting || (!teamView && selected.length>=30 && !checked)}
      onChange={event=>{
        const next = event.currentTarget.checked;setInspectedId(undefined);
        setSelected(previous=>next ? [...previous,item.id] : previous.filter(id=>id!==item.id));
      }} />;
  }
  function entryActions(item: Folder['entries'][number]) {
    if(item.svnOnly)return item.folder?null:<SvnItemPull item={item}/>;
    if(teamView)return <span className="item-menu">
      <button type="button" className="quick-info" aria-label={label(item.name+' 정보 보기','Show information for '+item.name)}
        onClick={()=>inspect(item)}><Info size={16}/></button>
      <button type="button" className="icon" aria-haspopup="dialog" aria-label={item.name+localizedUi("ui.actions-2")} title={localizedUi("ui.item-actions")}
      onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setContext({item,point:{x:r.left,y:r.bottom}})}}><Ellipsis/></button></span>;

    return writable || !item.folder ? (
      <span className="item-menu">

        {!item.folder && <button className="icon file-info-trigger"
          aria-label={item.name+' '+label('정보','information')} title={label('파일 정보','File information')}
          aria-haspopup="dialog" aria-expanded={fileInformation?.file.id===item.id}
          aria-controls={fileInformation?.file.id===item.id ? listFileInfoId : undefined}
          onClick={event=>{
            const anchor = event.currentTarget;
            setFileInformation(previous=>previous?.file.id===item.id ? null : {file:item,anchor});
          }}><Info aria-hidden="true" /></button>}
        {writable && !item.folder && (
          <button
            className="icon quick-move"
            aria-label={item.name + localizedUi("ui.move-to-folder-2")}
            title={localizedUi("ui.move-to-folder")}
            onClick={() => {
              setMoveFrom(item.parent_id ?? current.id);
              setManaged(item);
            }}
          >
            <FolderInput />
            <span><LocalizedUiText id="ui.move"/></span>
          </button>
        )}
        {writable && <button
          className="icon"
          aria-label={item.name + localizedUi("ui.manage")}
          title={localizedUi("ui.manage-items-2")}
          onClick={() => setManaged(item)}
        >
          <Ellipsis />
        </button>}
      </span>
    ) : null;
  }
  const linked=folder.current.svn?{...folder.current,svn:folder.current.svn,prefix:''}:folder.current.svnAncestor;
  const svnScope=active&&teamFolder&&!recent&&writable&&!designPreview&&linked?{accountId,id:linked.id,name:linked.name,repository:linked.svn.repository,prefix:linked.prefix}:undefined;
  const firstQuestion = !keywordView && (questionFile || shownFolder.id===initial.current.id) &&
    <FirstQuestion overlay={teamFolder} key={questionFile} fileId={questionFile} reveal={questionReveal} clear={()=>showQuestion('')}/>;
  const itemTypeControls=<DriveTypes value={['전체','폴더','파일'].indexOf(filter)} onChange={i=>setFilter(['전체','폴더','파일'][i])}/>;
  return (
    <section
      className="workspace" data-team-documents={teamView || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (mode === 'files' && !recent && writable && !busy) setDragging(true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (mode === 'files'&&!recent) upload(Array.from(e.dataTransfer.files));
      }}
      onDragLeave={(e) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        )
          setDragging(false);
      }}
    >
      <DriveLabelScope enabled={active&&teamFolder&&!folderLoading&&!recent&&!designPreview&&!searchQuery} current={current} revision={revision} items={folder.entries}>
      <div className="workspace-flow" inert={!!preview && active}>
      <div hidden={mode !== 'evidence'}>
        <EvidenceSearch key={previewScope} previewScope={previewScope} roots={roots} active={active && mode === 'evidence'} initialDocumentType={catalogFilter}
          initialProject={currentProject} open={hit=>openPreview({id:hit.fileId,name:hit.name,source:hit})}/>
      </div>
      <SvnScope scope={svnScope} revision={revision} updated={()=>{setRevision(n=>n+1);void read(current.id).then(next=>setFolder(old=>old.current.id===current.id?next:old)).catch(e=>setError(e.message))}}>
      <div hidden={mode !== 'files' && !keywordView}>
      <div className="content">
        {(!keywordView || shownFolder.parent_id) && <DriveHeader scene={showWorkspaceImage ? (personalPreview ? 'keywords' : 'drive') : undefined} root={shownFolder.parent_id===null}
        path={<>
        {!teamFolder && !designPreview && mode === 'files' && roots.length > 1 && <label className="drive-root-picker">
          <span>{label('저장소','Storage')}</span>
          <Dropdown className="form-select" value={trail[0].id} disabled={busy}
            onChange={event => onSelectRoot(event.target.value)}>
            {roots.map(root => <option key={root.id} value={root.id}>{root.name}</option>)}
          </Dropdown>
        </label>}
        <nav className="crumbs" aria-label={label('폴더 경로','Folder path')}>
          <button
            className="path-shortcut"
            disabled={busy || !current.parent_id}
            onClick={() => navigate(trail[0].id)}
            {...dropTarget(trail[0].id, trail[0].name)}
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
            {designPreview ? null : "/"}
          </span>
          {shownTrail.map((part, i) => (
            <span key={part.id}>
              {i > 0 && <ChevronRight size={14} />}{' '}
              {teamFolder && i===0 && roots.some(root=>root.id===part.id) ? (
                <TeamDrivePicker roots={roots} current={part.id} disabled={busy} choose={onSelectRoot}/>
              ) : i === shownTrail.length - 1 ? (
                teamFolder?<PathPicker name={part.name} ancestors={shownTrail.slice(0,-1).reverse()}
                  childrenFolders={folderLoading?[]:folder.entries.filter(item=>item.folder)} navigate={navigate} disabled={folderLoading}/>:<span aria-current="page">{part.name}</span>
              ) : (
                <button
                  disabled={busy}
                  onClick={() => navigate(part.id)}
                  {...dropTarget(
                    part.id,
                    shownTrail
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
        </>}
        guide={teamFolder&&firstQuestion}
        heading={!keywordView&&(
            <div className="folder-heading">
              <span className="folder-heading-icon">
                <FolderIcon aria-hidden="true" />
              </span>
              <div>
                <h1 ref={folderHeading} tabIndex={-1}>{shownFolder.name}</h1>
                <p aria-hidden={folderLoading || undefined} style={folderLoading ? {visibility:'hidden'} : undefined}>
                  {label('폴더','Folders')} {folder.entries.filter((i) => i.folder).length}
                  {label('개','')} <span>·</span> {label('파일','Files')}{' '}
                  {folder.entries.filter((i) => !i.folder).length}{label('개','')}
                </p>
              </div>
            </div>
        )}
        actions={teamFolder?{tab,changeTab,readOnly:!writable,connection:connectionTrigger,extra:<>
              <button type="button" className="drive-knowledge" aria-label={label('지식검색','Knowledge search')} disabled={folderLoading} onClick={()=>searchFolder?.(current.id)}><Search size={15}/><span>{label('지식검색','Knowledge search')}</span></button>
              {(canClassify||(!folderLoading&&!recent&&!designPreview&&!searchQuery)) && <>
                <button type="button" ref={moreActions.trigger} popoverTarget={moreActions.id} aria-expanded={moreActions.open} aria-controls={moreActions.id} aria-label={localizedUi("ui.more-actions")} title={localizedUi("ui.more-actions")} className="td-more-trigger"><Ellipsis size={18}/></button>
                <div ref={moreActions.panel} id={moreActions.id} popover="auto" role="group" aria-label={localizedUi("ui.more-actions-menu")} className="td-more-menu" onToggle={e=>moreActions.setOpen(e.newState==='open')}>
                  <LabelButton menu close={moreActions.close}/>
                  {writable&&!linked&&!folderLoading&&!recent&&!designPreview&&!searchQuery&&<button type="button" disabled={busy} onClick={()=>{moreActions.close();setCopyParent(current.id)}}><FolderInput size={16}/>{label('드라이브 간 복사','Copy between drives')}</button>}
                  {writable && !linked && !folderLoading && !recent && !searchQuery && <button type="button" disabled={busy} onClick={()=>{moreActions.close();setImportParent(current.id)}}><Link2 size={16}/>{label('SVN 동기화 폴더 연결','Connect SVN sync folder')}</button>}
                  {canClassify&&<button type="button" disabled={requesting || requested.length>0} onClick={()=>{moreActions.close();setShowBatch(true)}}><LocalizedUiText id="ui.reprocess-bibliography-by-format"/></button>}
                </div></>}
              </>,create:createAllowed&&<>
                <button disabled={folderLoading} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');setName('');setError('');dialog.current?.showModal();}}><FolderPlus size={16}/>{label('새 폴더','New folder')}</button>
                <button disabled={!uploadAllowed || busy} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');picker.current?.click();}}><Upload size={16}/>{label('파일 올리기','Upload files')}</button>
                {!linked && !folderLoading && !designPreview && <button type="button" disabled={busy||!uploadAllowed} onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');setFileImport(current.id)}}><FolderInput size={16}/>{label('파일 가져오기','Import files')}</button>}
              </>}:undefined}>
        {!keywordView&&(
            <div className="actions drive-heading-actions">
              {writable && !keywordView && <>
                  {designPreview && <button onClick={()=>searchFolder?.(current.id)}><LocalizedUiText id="ui.search-this-folder"/></button>}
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
                    disabled={busy || !uploadAllowed}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.pptx,.txt,.md,.epub,.xlsx,.xlsm,.csv,.hwpx"
                    aria-label={label('업로드할 파일','Files to upload')}
                    aria-describedby="upload-hint"
                    onChange={(e) => {
                      upload(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
              </>}
              {!teamFolder && connectionTrigger}
            </div>
        )}
        </DriveHeader>}
        <CurrentLabels/>
        {!folderLoading&&<SvnBar/>}
        {writable && !keywordView && <div className="upload-zone" data-dragging={dragging || undefined}>
          <Upload aria-hidden /><span>{label('이곳에 파일 놓기','Drop files here')}</span>
          <button className="primary" type="button" aria-describedby="upload-hint" disabled={busy} onClick={()=>picker.current?.click()}>{label('파일 선택','Choose files')}</button>
          <small id="upload-hint">{uploadHint}</small>
        </div>}
        {keywordView && active && <KeywordExplorer teamScope={designPreview ? {
          selected:keywordRoot, roots:previewLocations.filter(root=>!root.personal),
          onChange:id=>{setKeywordRoot(id);setTopicPair(undefined);setExplorerKeyword('');},
        } : undefined} folderId={scopedFolder} revision={revision}
          folderName={current.name} scope={topicScope} onScopeChange={scope=>{setTopicPair(undefined);setTopicScope(scope);}}
          selected={keywordFilter} paired={relatedKey} onSelect={selectTopic}
          onPair={label=>setTopicPair(label ? {scope:pairScope,label} : undefined)}/>}
        {(!keywordView || searchQuery) && <div className="tools drive-controls workspace-action-bar" data-filters-open={filtersOpen}>
          {keywordView && <div className="keyword-results-heading">
            <h2 id="keyword-results-title">{label('관련 문서','Related documents')}</h2>
            <p role="status">{remote?.query===searchQuery && !remote.error
              ? label(`‘${shownTopic}’ · 표시된 파일 ${visible.length}개`,
                `“${shownTopic}” · ${visible.length} ${visible.length===1 ? 'file' : 'files'} shown`)
              : shownTopic}</p>
          </div>}
          {teamView && !folderLoading && chosen.length ? <div className="file-search-controls td-action-slot"><TeamSelectionActions share={setSharing} key={chosen.map(i=>i.id).join(',')} items={chosen} writable={writable} reprocess={canClassify && !requesting && !requested.length?enqueueCatalog:undefined}
            clear={()=>setSelected([])} open={item=>item.folder?navigate(item.id,item):openPreview(item)} folderId={current.id} rootId={trail[0].id}
            refresh={()=>{setRevision(n=>n+1);return read(current.id).then(updated=>setFolder(previous=>previous.current.id===updated.current.id?updated:previous))}} notify={message=>notify({message})}/></div> : !keywordView && <div className="file-search-controls">
            {teamView && itemTypeControls}
            <DriveSearch value={query} onChange={setQuery} expanded={filtersOpen} toggle={()=>setFiltersOpen(!filtersOpen)} controls={filterPanelId} count={recent?Number(!!recentFormat):appliedFilterCount}/>
          </div>}
          {!keywordView && <div className="drive-filter-fields" id={filterPanelId}>
            {!recent&&(
            <Dropdown className="form-select drive-search-scope" id={filterPanelId+'-scope'} aria-label={label('파일 검색 범위','File search scope')} value={searchScope} onChange={event=>setSearchScope(event.currentTarget.value === 'space'?'space':'folder')}>
              <option value="folder">{label('현재 폴더와 하위 폴더','This folder and subfolders')}</option><option value="space">{label('팀 전체','Entire workspace')}</option>
            </Dropdown>
            )}
            {!teamView && itemTypeControls}
            {recent?<Dropdown className="form-select" aria-label={label('파일 형식','File format')} value={recentFormat} onChange={e=>setRecentFormat(e.target.value)}>
              <option value="">{label('모든 형식','All formats')}</option>
              {[...new Set(recentFiles.map(fileType))].sort().map(f=><option key={f}>{f}</option>)}
            </Dropdown>:<div className="catalog-filters">
              <input className="plain-search-input" aria-label={label('핵심 키워드','Keywords')} placeholder={label('핵심 키워드','Keywords')} value={keyword} maxLength={48} onChange={event=>setKeyword(event.target.value)}/>
              <Dropdown className="form-select" aria-label={label('자료 유형','Document type')} value={catalogFilter} onChange={e=>setCatalogFilter(e.target.value)}>
                <option value="">{label('모든 자료 유형','All document types')}</option><CatalogOptions activeOnly/>
              </Dropdown>
              {(projects.length>0 || currentProject) && <Dropdown className="form-select" aria-label={label('프로젝트 필터','Project filter')} value={currentProject} onChange={e=>setProjectFilter(e.target.value)}>
                <option value="">{label('모든 프로젝트','All projects')}</option>{[...new Set(currentProject ? [currentProject,...projects] : projects)].map(project=><option key={project}>{project}</option>)}
              </Dropdown>}
            </div>}
            {canClassify && !teamView && <div className="catalog-reprocess">
              <button type="button" aria-pressed={selecting} disabled={requesting || requested.length>0} onClick={()=>{
                setSelecting(!selecting);
                setSelected([]);
              }}>{selecting ? localizedUi("ui.deselect") : label('재추출할 파일 선택','Select files to re-extract')}</button>
              {requested.length>0 && <LoadingStatus>{requested.length}<LocalizedUiText id="ui.documents-reprocessing" englishLeadingSpace/></LoadingStatus>}
              {selecting && <button type="button" disabled={!selected.length || requesting} onClick={()=>{
                void enqueueCatalog(selected).catch(error=>setError(error.message));
              }}>{label(`선택한 ${selected.length}개 문서 정보·키워드 재추출`,`Re-extract metadata and keywords for ${selected.length} selected`)}</button>}
              {!selecting && <button type="button" disabled={requesting || requested.length>0}
                onClick={()=>setShowBatch(true)}>{label('형식별 서지 재처리','Reprocess bibliography by format')}</button>}
            </div>}
          </div>}
          <DriveDisplay catalog disabled={busy} refresh={()=>void perform(async()=>{
              if (keywordView) setRemote(undefined);
              else setFolder(await read(current.id));
              setRevision(n=>n+1);
            })} id={keywordView?undefined:filterPanelId+'-sort'} sortKey={sortKey} sort={setSort} descending={descending}
            reverse={()=>{setRecentSorted(true);setDescending(!descending)}} grid={grid} layout={layout=>chooseView(layout==='grid')}
            details={teamView?details:undefined} toggleDetails={()=>{setInspectedId(undefined);setDetailsTab('info');setDetails(!details)}}>
            {!keywordView && writable && (!teamView || uploadState==='pending') &&
              <UploadProgressButton state={uploadState === 'failed' ? 'idle' : uploadState} disabled={busy} title={uploadHint}
                onClick={()=>picker.current?.click()}/>}
          </DriveDisplay>
          {designPreview && !keywordView && <div className="sticky-drive-path" title={shownTrail.map(part=>part.name).join(' / ')}>
            {shownTrail.map(part=>part.name).join(' / ')}
          </div>}
        </div>}
        {error && <p role="alert"><UiMessage text={error}/></p>}
        {canClassify && !keywordView && showBatch && <BibliographyBatch close={()=>setShowBatch(false)} enqueue={enqueueCatalog}/> }
        {!keywordView && <UploadFeedback step={uploadStep} failure={failedUpload} progress={uploadPercent} busy={uploadState==='pending'}
          retry={()=>{if(failedUpload) upload(failedUpload.issues.map(issue=>issue.file), failedUpload.parent, failedUpload.target);}}
          dismiss={()=>{setFailedUpload(null);setUploadState('idle');}}/>}
        {active&&teamFolder&&writable&&!linked&&copyParent===current.id&&<DriveCopy parent={current.id} title={trail.map(i=>i.name).join(' / ')||current.name} files={folder.entries} canImport={uploadAllowed} close={()=>setCopyParent('')} done={name=>{
          setCopyParent('');notify({message:label('복사 완료 · ','Copied · ')+name});setRevision(n=>n+1);
          void read(current.id).then(next=>setFolder(old=>old.current.id===current.id?next:old)).catch(e=>setError(e.message));
        }}/>}
        {active && teamFolder && uploadAllowed && !linked && fileImport===current.id && <RepositoryFileImport parent={current.id}
          destination={trail.map(part=>part.name).join(' / ')||current.name}
          close={()=>setFileImport(null)} updated={count=>{
            notify({message:count+'개 파일을 가져왔습니다.'});
            setQuery('');setFilter('전체');setRevision(n=>n+1);
            void read(current.id).then(next=>setFolder(previous=>previous.current.id===current.id?next:previous)).catch(reason=>setError(reason.message));
          }}/>}
        {active && teamFolder && writable && !linked && !folderLoading && importParent===current.id && <ImportRepositoryDialog folderId={current.id} close={()=>setImportParent(null)} complete={()=>{
          setImportParent(null);
          notify({message:label('현재 위치에 폴더를 만들고 외부 저장소를 연결했습니다.','Created and connected the folder here.')});
          void read(current.id).then(next=>setFolder(previous=>previous.current.id===current.id?next:previous)).catch(reason=>setError(reason.message));
        }}/>}
        {!teamView && firstQuestion}
        {busy && !folderLoading && uploadState!=='pending' && <LoadingStatus>{progress || localizedUi("ui.processing-file")}</LoadingStatus>}
        <div className={teamView?"td-list-split":undefined}><div className={teamView?"td-results":undefined}>
        <SvnListing rows={visible} include={!recent&&!folderLoading&&!searchQuery&&!catalogFilter&&!currentProject} accept={acceptEntry} compare={compareEntries}>{listed=><PagedRows inspectedId={details?inspectedId:undefined} rows={listed} scope={JSON.stringify([selectionKey,sortKey,descending])}>{pageRows=>{
          const ids=pageRows.filter(item=>!item.svnOnly).map(item=>item.id);
          const picked=ids.filter(id=>selected.includes(id)).length;
          function checkPage(on:boolean){
            setInspectedId(undefined);
            setSelected(previous=>on?[...new Set([...previous,...ids])]:previous.filter(id=>!ids.includes(id)));
          }
          return <>
        {active && teamFolder && !recent && writable && current.parent_id && !listed.length && !folderLoading && !searchQuery && !appliedFilterCount &&
          <EmptyTeamFolder key={accountId+':'+current.id} folderId={current.id} linked={!!linked} updated={()=>{void read(current.id).then(next=>setFolder(previous=>previous.current.id===current.id?next:previous)).catch(reason=>setError(reason.message))}} empty={!folder.entries.length} busy={busy} upload={()=>picker.current?.click()}/>}
        {recent&&recentState?.key===recentKey&&recentState.error?<p role="alert">{recentState.error}</p>:folderLoading || (recent&&recentState?.key!==recentKey) || (searchQuery && remote?.query !== searchQuery)
          ? <ContentSkeleton layout={grid?'grid':'list'} label={folderLoading
            ? label('폴더를 불러오는 중…','Loading folder…') : label('파일을 찾고 있습니다…','Finding files…')} />
          : searchQuery && remote?.error ? <p role="alert">{remote.error}</p>
          : keywordView && !searchQuery ? null
           : listed.length > 0 ? !grid && desktopList ? (
          <FileTable rows={pageRows} sortKey={sortKey} descending={descending} writable={writable}
            team={teamView} selectAll={teamView?<input type="checkbox" aria-label={localizedUi("ui.select-all")} checked={ids.length>0 && picked===ids.length} disabled={!ids.length}
              ref={node=>{if(node)node.indeterminate=picked>0 && picked<ids.length}} onChange={e=>checkPage(e.target.checked)}/>:undefined} selection={teamView || selecting ? selectionControl : undefined} sort={setSort} rowProps={rowBindings} open={entryButton} noteAction={noteAction} actions={entryActions} />
        ) : (
          <>
            <div className={'list-head' + (grid ? ' hide' : '')}>
              <span><LocalizedUiText id="ui.name"/></span>
              <span><LocalizedUiText id="ui.type"/></span>
              <span><LocalizedUiText id="ui.size"/></span>
              <span><LocalizedUiText id="ui.added"/></span>
              <span />
            </div>
            <ul className={grid ? 'items grid' : 'items'} data-catalog-selecting={(teamView || selecting) || undefined}>
              {pageRows.map((item) => {
                const type = fileType(item);
                const inside = (
                  <>
                    <span data-svn={item.folder && item.svn && !grid ? true : undefined}
                      className={
                        'file-icon ' +
                        (item.folder
                          ? 'folder'
                          : type === 'PDF'
                            ? 'pdf'
                            : 'doc')
                      }
                    >
                      {item.folder ? (grid ? <span className="cover-glyph" data-svn={item.svn?true:undefined} aria-hidden="true"><FolderIcon/></span> : <FolderIcon/>)
                        : <DocumentArt name={item.name} className={type==='PPTX' ? 'art-thumbnail slide-cover' : 'art-thumbnail'}
                            src={item.thumbnail?.image ? '/api/files/'+item.id+'/thumbnail' : undefined}/>}
                    </span>
                    <span className="filename">
                      <span>{!item.location && <SvnMark name={item.name} folder={item.folder}/>}{item.name}</span>
                      {item.svnOnly&&<SvnOnlyLabel/>}
                      {!!item.location?.length && <small className="search-entry-location">{item.location.join(' / ')}</small>}
                      {item.note_match && <small className="search-entry-location" title={item.note_match.snippet}><LocalizedUiText id="ui.matched-in-note"/> {item.note_match.title}<br/>{item.note_match.snippet}</small>}
                      {!teamView && !item.folder && <FileKeywords keywords={item.keywords} />}
                      {item.folder && item.file_count !== undefined && (
                        <small className="folder-count">
                          {item.file_count === 0
                            ? localizedUi("ui.no-file")
                            : localizedUi("ui.0-files-including-descendants", item.file_count)}
                        </small>
                      )}
                    </span>
                    <LabelMarks item={item}/>
                    {(!item.folder||!teamFolder)&&<span className="kind">{type}
                      {grid && !item.folder && <> · {fileSize(item.size)}</>}
                      {item.knowledge_state && grid && <small className="file-state" data-state={item.knowledge_state}>{indexLabels[item.knowledge_state]}</small>}
                    </span>}
                    <span className="entry-meta">
                      <span
                        aria-label={localizedUi("ui.size")}
                        title={
                          item.size == null
                            ? undefined
                            : item.size.toLocaleString() + localizedUi("ui.bytes-2")
                        }
                      >
                        {fileSize(item.size)}
                      </span>
                      {!item.svnOnly&&<time
                        aria-label={localizedUi("ui.added")}
                        dateTime={item.registered_at ?? undefined}
                        title={
                          item.registered_at
                            ? new Date(item.registered_at).toLocaleString(
                                label('ko-KR','en-US'),
                              )
                            : undefined
                        }
                      >
                        {item.registered_at
                          ? new Date(item.registered_at).toLocaleDateString(
                              label('ko-KR','en-US'),
                            )
                          : '—'}
                      </time>}
                      {teamView && !grid && !item.folder && <span className="entry-format">{type}</span>}
                    </span>
                    <span className="row-action">
                      {item.folder ? <ChevronRight /> : <Eye />}
                    </span>
                  </>
                );
                if (grid) return <li key={item.id} {...rowBindings(item)} className="file-grid-card" data-picked={teamView && selected.includes(item.id) || undefined}>
                  {teamView && !item.svnOnly && <label className="td-tile-pick"><input type="checkbox" aria-label={item.name+localizedUi("ui.select-3")} checked={selected.includes(item.id)} onChange={e=>{setInspectedId(undefined);setSelected(e.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}}/></label>}
                  {selecting && !item.folder && <span className="catalog-selection-cell">{selectionControl(item)}</span>}
                  {entryButton(item,inside)}
                  <footer className="file-grid-footer">
                    <span>{item.svnOnly?'SVN':item.registered_at ? localizedUi("ui.added-2")+new Date(item.registered_at).toLocaleDateString(label('ko-KR','en-US')) : item.folder ? '' : localizedUi("ui.no-added-date")}</span>
                    {!item.folder&&!item.svnOnly&&!searchQuery&&<SvnFileCommit items={[item]} row/>}{noteAction(item)}{entryActions(item)}
                  </footer>
                </li>;
                return (
                  <li
                    key={item.id}
                    {...rowBindings(item)}
                    className={writable ? 'manageable' : undefined}
                  >
                    {(teamView || selecting) && <span className="catalog-selection-cell">{selectionControl(item)}</span>}
                    {entryButton(item, inside)}
                    {!item.folder&&!item.svnOnly&&!searchQuery&&<SvnFileCommit items={[item]} row/>}{noteAction(item)}{entryActions(item)}
                  </li>
                );
              })}
            </ul>
          </>
        ) : recent ? <p role="status">{label('이 위치에서 최근에 연 파일이 없습니다.','No recent files here.')}</p> : teamFolder && !recent && writable && current.parent_id && !folder.entries.length && !searchQuery && !appliedFilterCount
          ? null : (
          <div className="empty">
            <span className="empty-icon">
              {searchQuery ? <Search /> : <FolderIcon />}
            </span>
            <h2>
              {searchQuery
                ? label('검색 결과가 없습니다','No matching files')
                : filter === '전체'
                  ? localizedUi("ui.folder-is-empty")
                  : filter + localizedUi("ui.no-items")}
            </h2>
            {searchQuery ? (
              <button onClick={()=>{setQuery('');setKeyword('');}}>{label('검색어 지우기','Clear search')}</button>
            ) : filter !== '전체' ? (
              <button onClick={() => setFilter('전체')}><LocalizedUiText id="ui.view-all"/></button>
            ) : (
              writable && <p><LocalizedUiText id="ui.drop-files-here-or-upload-them"/></p>
            )}
          </div>
        )}</>}}</PagedRows>}</SvnListing></div>
        {teamView && details && (!keywordView || searchQuery) && <TeamDocumentDetails navigation={detailIndex>=0&&<>
          <DetailNavigation index={detailIndex} count={detailRows.length} select={index=>inspect(detailRows[index])}/>
          <button type="button" className="inspector-open" onClick={()=>{
            const entry=detailRows[detailIndex];
            if(entry.folder)navigate(entry.id,entry);else openPreview(entry);
          }}>{detailRows[detailIndex].folder?label('폴더 열기','Open folder'):label('크게 보기','Expand')}</button>
        </>} uploadAllowed={uploadAllowed} updated={()=>{setRevision(n=>n+1);void read(current.id).then(next=>setFolder(old=>old.current.id===current.id?next:old)).catch(reason=>setError(reason.message))}} currentFolder={teamFolder&&!folderLoading?folder.current:undefined} tab={detailsTab} setTab={setDetailsTab} noteCount={noteCount} onNotesChanged={updateNoteCount} accountId={accountId} writable={writable} admin={canClassify} selected={folderLoading?[]:inspectedId?visible.filter(i=>i.id===inspectedId):chosen} location={shownTrail.map(p=>p.name).join(' / ')} close={()=>setDetails(false)}/>}</div>
      </div>
      </div>
      </SvnScope>
      </div>
      {mode === 'trash' && active && (
        <TrashPage canPurge={canPurge} writable={teamWritable} refreshKey={revision}
          restore={setManaged}
          onPurged={()=>notify({message:'휴지통에서 삭제했습니다. 원본과 버전의 저장소 정리를 요청했습니다.'})}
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
              setRevision(n=>n+1);
              notify({tone:'success',message:move.item.name + ' 항목을 이동했습니다.'});
            });
          }}
        />
      )}
      {teamView && writable && sharing && <TeamShareDialog key={sharing.id} file={sharing} close={()=>setSharing(null)}/>}
      {context && <FileActions share={teamView && allowItem(context.item,'update') ? ()=>setSharing(context.item) : undefined} copyLink={teamView?()=>{void navigator.clipboard.writeText(new URL(filePreviewUrl(context.item.id),location.origin).href).then(()=>notify({message:'링크를 복사했습니다.'})).catch(()=>setError('링크를 복사할 수 없습니다.'))}:undefined} details={teamView?()=>inspect(context.item):undefined} item={context.item} point={context.point} writable={teamWritable} updateAllowed={allowItem(context.item,'update')} createAllowed={allowItem(context.item,'create')} deleteAllowed={allowItem(context.item,'delete')}
        close={()=>setContext(null)} choose={action=>{
          const {item} = context;
          setContext(null);
          if(action==='question'){showQuestion(item.id,true);return;}
          if(action==='open'){
            if(item.folder) void navigate(item.id,item);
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
            const messages = {disconnect:'SVN 연결을 해제했습니다. 폴더와 파일은 유지됩니다.',rename:'이름을 변경했습니다.',move:'이동했습니다.',trash:'휴지통으로 옮겼습니다.',restore:'복원했습니다.'};
            notify({message:messages[action]});
            setMoveFrom(null);
            setManaged(null);
            setInitialAction(undefined);
            setRevision((n) => n + 1);
            void perform(async () => {
              try {
                setFolder(await read(current.id));
              } catch (e) {
                if ((e as { status?: number }).status !== 404) throw e;
                const root = await read(trail[0].id);
                setFolder(root);
                setTrail([root.current]);
              }
            });
          }}
        />
      )}
      {fileInformation && active && visible.some(item=>item.id===fileInformation.file.id) &&
        <ListFileInformation key={fileInformation.file.id} file={fileInformation.file}
          anchor={fileInformation.anchor} close={()=>setFileInformation(currentInfo=>
            currentInfo?.anchor===fileInformation.anchor ? null : currentInfo)} />}
      {preview && active && (
        <FilePreview
          key={preview.id}
          file={preview}
          accountId={accountId}
          detailsPane={teamView?{open:details,toggle:setDetails,content:visible.some(f=>f.id===preview.id)?<TeamDocumentDetails tab={detailsTab} setTab={setDetailsTab} noteCount={noteCount} onNotesChanged={updateNoteCount} accountId={accountId} writable={writable} admin={canClassify} panelId="preview-document-details" selected={visible.filter(f=>f.id===preview.id)} location={trail.map(p=>p.name).join(' / ')} close={()=>setDetails(false)}/>:undefined}:{open:previewDetails,toggle:setPreviewDetails}}
          returnToSearch={mode==='evidence'}
          source={preview.source}
          writable={updateAllowed}
          canClassify={canClassify&&updateAllowed}
          onClassified={()=>{setRevision(n=>n+1); void read(current.id).then(setFolder).catch(e=>setError(e.message));}}
          onRestored={(version)=>{
            closePreview();
            setRevision(n=>n+1);
            notify({message:`v${version}으로 복원했습니다.`});
            void read(current.id).then(setFolder).catch(e=>setError(e.message));
          }}
          close={closePreview}
        />
      )}
      {dragging && (
        <div className="drop">
          <Upload />
          <strong><LocalizedUiText id="ui.upload-files-to-this-folder"/></strong>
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
                setRevision(n=>n+1);
                setFilter('전체');
                setQuery('');
                notify({message:'폴더를 만들었습니다.'});
              });
            }}
          >
            <header>
              <h2 id="folder-title">{label('새 폴더','New folder')}</h2>
              <CloseButton className="icon" label={label('닫기','Close')} onClick={() => dialog.current?.close()} />
            </header>
            <label><LocalizedUiText id="ui.folder-name"/><input
                autoFocus
                required
                maxLength={200}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {error && <p role="alert"><UiMessage text={error}/></p>}
            <footer>
              <button type="button" onClick={() => dialog.current?.close()}><LocalizedUiText id="ui.cancel"/></button>
              <button className="primary" disabled={busy || !name.trim()}><LocalizedUiText id="ui.create"/></button>
            </footer>
          </form>
        </dialog>
      )}
      </DriveLabelScope>
    </section>
  );
}
