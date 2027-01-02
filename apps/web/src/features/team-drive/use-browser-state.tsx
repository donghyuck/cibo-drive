import { useFileView } from './use-file-view';
import { useDriveLocale as useUiLocale, useDriveLocale } from '../../shared/i18n/drive-language';
import { useAnchoredPopover } from '../../shared/ui/anchored-popover';
import { type UploadState } from './upload-progress-button';
import type { StorageRoot } from '../settings/storage-settings';
import { OperationNoticeContext } from '../workspace/operation-toast';
import { CatalogTypes, keywordKey, useCatalogLabel, matchesCatalog } from '../workspace/catalog-fields';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { type FileAction } from './file-actions';
import { type DriveItem } from './entry-tools';
import { type EvidenceHit } from '../search/evidence-search';
import { FirstQuestion } from '../workspace/first-question';
import { recordRecentDocument } from '../workspace/recent-documents';
import { api, uploadFile } from '../../shared/api/drive-api';
import { uploadBatch, type UploadStep } from './upload-batch';
import { type UploadFailure } from './upload-feedback';
import type { WorkspaceView } from '../workspace/sidebar';
import { DriveTypes, type DriveTab } from '../workspace/drive-header';
import { fileSize, fileType } from './file-table';

import type { Folder, FolderPath } from '../../folder';
import { useFirstQuestion } from '../workspace/use-first-question';
import { designPreview } from '../../shared/preferences';
import { markRecent, locations } from '@cibo/demo';
import { useRecentFiles } from './use-recent-files';
import { useCatalogQueue } from './use-catalog-queue';
import { useFileDrag } from './use-file-drag';
import { useSourceLink } from './use-source-link';

function folderAncestors(path?: FolderPath): Folder['current'][] | undefined {
  const names = path?.location;
  const ids = path?.ancestor_ids;
  if (!ids?.length || !names || ids.length !== names.length) return;
  return ids.map((id, index) => ({ id, name: names[index], parent_id: ids[index - 1] ?? null }));
}

export function useBrowserState({
  previewScope,
  searchFolder,
  personalPreview,
  connectionTrigger,
  initial,
  recentScope,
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
  personalPreview?: boolean;
  connectionTrigger?: ReactNode;
  recentScope?: string;
  previewScope?: string;
  searchFolder?: (id: string) => void;
  initial: Folder;
  accountId: string;
  canPurge: boolean;
  canClassify: boolean;
  writable: boolean;
  mode: WorkspaceView;
  onMode: (mode: WorkspaceView) => void;
  onSelectRoot: (rootId: string) => void;
  onRootChange: (rootId: string) => void;
  roots: StorageRoot[];
  active: boolean;
  uploadLimit?: number;
}) {
  const { t: localizedUi } = useUiLocale();

  const { label } = useDriveLocale();
  const [folder, setFolder] = useState(initial);
  const createAllowed = teamWritable && (folder.permissions?.create ?? true);
  const updateAllowed = teamWritable && (folder.permissions?.update ?? true);
  const deleteAllowed = teamWritable && (folder.permissions?.delete ?? true);
  const writable = createAllowed || updateAllowed || deleteAllowed;
  const permissionsFor = (item: DriveItem) =>
    roots.find((root) => root.id === item.ancestor_ids?.[0])?.permissions ?? folder.permissions;
  const allowItem = (item: DriveItem, operation: 'create' | 'update' | 'delete') =>
    teamWritable && (permissionsFor(item)?.[operation] ?? true);
  useEffect(() => {
    if (uploadLimit !== undefined) setFolder((previous) => ({ ...previous, uploadLimitMiB: uploadLimit }));
  }, [uploadLimit]);
  const [copyParent, setCopyParent] = useState('');
  const [fileImport, setFileImport] = useState<string | null>(null);
  const [importParent, setImportParent] = useState<string | null>(null);
  const guideKey = 'cibo.first-question.' + accountId + '.' + initial.current.id;
  const { questionFile, questionReveal, showQuestion } = useFirstQuestion(guideKey);
  const uploadSize = fileSize(folder.uploadLimitMiB * 1024 ** 2);
  const uploadHint =
    label(`파일당 최대 약 ${uploadSize}`, `Up to approx. ${uploadSize} per file`) +
    ' · PDF, DOCX, PPTX, XLSX, XLSM, CSV, HWPX, TXT, MD, EPUB';
  const [savedTrail, setTrail] = useState(() => [...(folderAncestors(initial) ?? []), initial.current]);
  function withRootName(part: Folder['current']) {
    const name = roots.find((root) => root.id === part.id)?.folderName;
    return name && name !== part.name ? { ...part, name } : part;
  }
  const trail = savedTrail.map(withRootName);
  const [preview, setPreview] = useState<(Pick<DriveItem, 'id' | 'name'> & { source?: EvidenceHit; replaced?: boolean }) | null>(
    null,
  );
  const [fileInformation, setFileInformation] = useState<{
    file: Pick<DriveItem, 'id' | 'name'>;
    anchor: HTMLButtonElement;
  } | null>(null);
  const previewTrigger = useRef<HTMLElement | null>(null);
  const [previewDetails, setPreviewDetails] = useState(false);
  function openPreview(file: NonNullable<typeof preview>) {
    setPreviewDetails(Boolean(fileInformation));
    setFileInformation(null);
    previewTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (designPreview) markRecent(file.id);
    else if (recentScope) {
      const item = visible.find((entry) => entry.id === file.id);
      recordRecentDocument(recentScope, {
        id: file.id,
        name: file.name,
        path: item?.location ?? trail.map((part) => part.name),
        size: item?.size,
        registered_at: item?.registered_at,
        hasThumbnail: item?.thumbnail?.image,
      });
    }
    setPreview(file);
  }
  const filterPanelId = useId();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchScope, setSearchScope] = useState<'folder' | 'space'>('folder');
  const [remote, setRemote] = useState<{ query: string; items: Folder['entries']; error?: string }>();
  const [moveFrom, setMoveFrom] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Pick<DriveItem, 'id' | 'name'> | null>(null);
  const [context, setContext] = useState<{ item: DriveItem; point: { x: number; y: number } } | null>(null);
  const [initialAction, setInitialAction] = useState<Exclude<FileAction, 'open' | 'question'>>();
  const [managed, setManaged] = useState<DriveItem | null>(null);
  const [revision, setRevision] = useState(0);
  const catalogLabel = useCatalogLabel();
  const [driveKeyword, setDriveKeyword] = useState('');
  const [explorerKeyword, setExplorerKeyword] = useState('');
  const [topicPair, setTopicPair] = useState<{ scope: string; label: string }>();
  const [topicScope, setTopicScope] = useState<'folder' | 'space'>('folder');
  const [keywordRoot, setKeywordRoot] = useState('');
  const previewLocations = designPreview ? locations() : [];
  const keywordView = mode === 'keywords';
  const keyword = keywordView ? explorerKeyword : driveKeyword;
  const selectTopic = (label: string) => {
    setTopicPair(undefined);
    setExplorerKeyword(label);
  };
  const setKeyword = keywordView ? selectTopic : setDriveKeyword;
  const teamFolder = mode === 'files' && !personalPreview;
  const teamView = teamFolder || keywordView;
  const [tab, setTab] = useState<DriveTab>('files');
  const recent = teamFolder && tab === 'recent';
  const { recentFormat, setRecentFormat, recentSorted, setRecentSorted, recentState, recentKey } = useRecentFiles(
    folder,
    revision,
    recent,
    active,
    recentScope,
  );
  const uploadAllowed = createAllowed && !roots.find((root) => root.id === trail[0]?.id)?.writesPaused;
  const [details, setDetails] = useState(false);
  const [detailsTab, setDetailsTab] = useState<'info' | 'notes'>('info');
  const [inspectedId, setInspectedId] = useState<string>();
  const moreActions = useAnchoredPopover('end');
  const {
    selecting,
    setSelecting,
    selected,
    setSelected,
    requesting,
    showBatch,
    setShowBatch,
    requested,
    setRequested,
    enqueueCatalog,
  } = useCatalogQueue();

  const {
    query,
    setQuery,
    filter,
    setFilter,
    descending,
    setDescending,
    grid,
    setGrid,
    sortKey,
    setSortKey,
    desktopList,
    setSort,
    chooseView,
  } = useFileView(teamView, setRecentSorted);
  const [uploadStep, setUploadStep] = useState<UploadStep>();
  const [uploadState, setUploadState] = useState<UploadState>('idle');
  const [failedUpload, setFailedUpload] = useState<(UploadFailure & { parent: string }) | null>(null);
  useEffect(() => {
    if (uploadState !== 'done') return;
    const reset = setTimeout(() => setUploadState('idle'), 2000);
    return () => clearTimeout(reset);
  }, [uploadState]);
  const [uploadPercent, setUploadPercent] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [pendingTrail, setPendingTrail] = useState<Folder['current'][] | null>(null);
  const folderLoading = pendingTrail !== null;
  const shownTrail = pendingTrail?.map(withRootName) ?? trail;
  const shownFolder = shownTrail.at(-1)!;
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const notify = useContext(OperationNoticeContext);

  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  useSourceLink(setPreview, setError);
  const keywordFilter = keywordKey(keyword);
  const filenameQuery = keywordView ? '' : query.trim();
  const scopedFolder =
    keywordView && designPreview
      ? keywordRoot || undefined
      : (keywordView ? topicScope : searchScope) === 'folder'
        ? folder.current.id
        : undefined;
  const pairScope = JSON.stringify([scopedFolder, keywordFilter]);
  const relatedTopic = keywordView && topicPair?.scope === pairScope ? topicPair.label : '';
  const relatedKey = keywordKey(relatedTopic);
  const shownTopic = relatedTopic ? keyword + ' + ' + relatedTopic : keyword;
  const searchQuery =
    active && !recent && (mode === 'files' || keywordView) && (filenameQuery || keywordFilter)
      ? new URLSearchParams({
          q: filenameQuery,
          cards: '1',
          folders: '1',
          ...(keywordView ? { topics: '1' } : {}),
          ...(relatedKey ? { related: relatedKey } : {}),
          ...(scopedFolder ? { folderId: scopedFolder } : {}),
          ...(keywordFilter ? { keyword: keywordFilter } : {}),
        }).toString()
      : '';
  useEffect(() => {
    if (!searchQuery) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api('search?' + searchQuery, { signal: controller.signal })
        .then((items) => {
          if (!controller.signal.aborted) setRemote({ query: searchQuery, items });
        })
        .catch((error) => {
          if (!controller.signal.aborted) setRemote({ query: searchQuery, items: [], error: error.message });
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, revision]);
  useLayoutEffect(() => {
    if (preview || !previewTrigger.current) return;
    if (active && previewTrigger.current.isConnected) previewTrigger.current.focus({ preventScroll: true });
    previewTrigger.current = null;
  }, [preview, active]);
  function closePreview() {
    setPreview(null);
    const url = new URL(location.href);
    if (url.searchParams.has('file')) {
      for (const key of ['file', 'segment', 'offset', 'length', 'revision']) url.searchParams.delete(key);
      history.replaceState(history.state, '', url);
    }
  }
  useEffect(() => {
    setPreview(null);
  }, [active, mode]);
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
          if (!controller.signal.aborted) setFolder((old) => (old === folder ? next : old));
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
  const read = (id: string): Promise<Folder> => api('folder?id=' + encodeURIComponent(id));
  useEffect(() => {
    if (!requested.length || !canClassify) return;
    const controller = new AbortController();
    const ids = new URLSearchParams({ ids: requested.join(',') });
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const status = await api('admin/catalog/reprocess?' + ids, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (status.pending) {
          timer = setTimeout(check, 2000);
          return;
        }
        const updated = await api('folder?' + new URLSearchParams({ id: folder.current.id }), { signal: controller.signal });
        if (controller.signal.aborted) return;
        setFolder(updated);
        setRequested([]);
        setRevision((n) => n + 1);
        notify({
          tone: status.failed ? 'warning' : 'success',
          message: `자료 재처리 완료 ${status.completed}개 · 실패 ${status.failed}개 · 자료 없음 ${status.unavailable}개`,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        setRequested([]);
        setError((error as Error).message);
      }
    }
    timer = setTimeout(check, 2000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [requested, canClassify, folder.current.id]);
  function navigate(id: string, result?: FolderPath & { name: string }) {
    setTab('files');
    void perform(async () => {
      const knownIndex = savedTrail.findIndex((part) => part.id === id);
      const ancestors = knownIndex >= 0 ? savedTrail.slice(0, knownIndex) : (folderAncestors(result) ?? savedTrail);
      const destination =
        knownIndex >= 0 ? savedTrail[knownIndex] : (result ?? folder.entries.find((item) => item.id === id && item.folder));
      setPendingTrail(
        destination ? [...ancestors, { id, name: destination.name, parent_id: ancestors.at(-1)?.id ?? null }] : savedTrail,
      );
      try {
        const next = await read(id);
        setFolder(next);
        const nextTrail = [...(folderAncestors(next) ?? ancestors), next.current];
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
  const { move, setMove, dragStart, endDrag, dropTarget } = useFileDrag(writable, busy, current, trail);
  function upload(files: File[], parent = current.id, target = trail.map((part) => part.name).join(' / ') || current.name) {
    if (!files.length || pending.current || !writable) return;
    if (!uploadAllowed) {
      setError('이 저장소의 쓰기가 일시 중지되었습니다.');
      return;
    }
    setFailedUpload(null);
    setUploadStep(undefined);
    setUploadState('pending');
    void perform(async () => {
      let completed = 0;
      try {
        const { limitMiB } = await api('upload-policy');
        setFolder((previous) => ({ ...previous, uploadLimitMiB: limitMiB }));
        const issues = await uploadBatch(
          files,
          (step) => {
            setUploadStep(step);
            setUploadPercent(undefined);
          },
          async (file) => {
            if (file.size > limitMiB * 1024 * 1024)
              throw new Error(
                label(
                  `파일당 최대 약 ${fileSize(limitMiB * 1024 ** 2)}까지 업로드할 수 있습니다.`,
                  `Files can be up to approx. ${fileSize(limitMiB * 1024 ** 2)}.`,
                ),
              );
            const params = new URLSearchParams({ parent, name: file.name });
            const uploaded = await uploadFile('files?' + params, file, setUploadPercent);
            completed++;
            if (files.length === 1 && uploaded?.id) showQuestion(uploaded.id);
          },
        );
        if (issues.length) setFailedUpload({ issues, parent, target });
        setUploadState(issues.length ? 'failed' : 'done');
      } catch (error) {
        setUploadState('failed');
        setFailedUpload({ issues: files.map((file) => ({ file, message: (error as Error).message })), parent, target });
      } finally {
        setUploadPercent(undefined);
        if (completed) {
          notify({ message: label(`${completed}개 파일을 업로드했습니다.`, `Uploaded ${completed} file(s).`) });
          setQuery('');
          setFilter('전체');
          setRevision((n) => n + 1);
          if (current.id === parent) {
            const updated = await read(parent);
            setFolder((previous) => (previous.current.id === parent ? updated : previous));
          }
        }
      }
    });
  }
  const [selectedCatalogType, setCatalogFilter] = useState('');
  const catalogTypes = useContext(CatalogTypes);
  const catalogFilter = catalogTypes.some((type) => type.id === selectedCatalogType && type.active) ? selectedCatalogType : '';
  const [projectFilter, setProjectFilter] = useState('');
  function changeTab(next: DriveTab) {
    setTab(next);
    setRecentSorted(false);
    setRecentFormat('');
    setFilter('전체');
    setQuery('');
    setDriveKeyword('');
    setSearchScope('folder');
    setFiltersOpen(false);
    setCatalogFilter('');
    setProjectFilter('');
    setDetails(false);
    setSelected([]);
  }
  const recentFiles = recentState?.key === recentKey ? recentState.files : [];
  const results = recent
    ? recentFiles.filter(
        (f) =>
          (!recentFormat || fileType(f) === recentFormat) &&
          f.name.normalize('NFC').toLowerCase().includes(filenameQuery.normalize('NFC').toLowerCase()),
      )
    : searchQuery
      ? remote?.query === searchQuery
        ? remote.items
        : []
      : folder.entries;
  const projects = [...new Set(results.flatMap((item) => (item.project ? [item.project] : [])))].sort();
  const currentProject = projectFilter;
  const appliedFilterCount =
    Number(searchScope === 'space') +
    Number(filter !== '전체') +
    Number(!!keywordFilter) +
    Number(!!catalogFilter) +
    Number(!!currentProject);
  const effectiveFilter = keywordView ? '전체' : filter;
  const showWorkspaceImage =
    !keywordView && (teamFolder || folderLoading || !searchQuery) && (!personalPreview || !shownFolder.parent_id);
  const selectionKey = JSON.stringify([
    current.id,
    mode,
    recent,
    recentFormat,
    filenameQuery,
    keywordFilter,
    relatedKey,
    scopedFolder,
    searchScope,
    filter,
    catalogFilter,
    currentProject,
  ]);
  useEffect(() => {
    setFileInformation(null);
  }, [selectionKey, active, grid, desktopList]);
  useEffect(() => {
    setInspectedId(undefined);
    setDetailsTab('info');
  }, [selectionKey, active]);
  useEffect(() => {
    setSelecting(false);
    setSelected([]);
  }, [selectionKey]);
  type ListedEntry = Folder['entries'][number];
  const acceptEntry = (item: ListedEntry) =>
    (effectiveFilter === '전체' || (effectiveFilter === '폴더') === item.folder) &&
    (keywordView ||
      ((!catalogFilter || (!item.folder && matchesCatalog(item.document_type, catalogFilter))) &&
        (!currentProject || item.project === currentProject)));
  const compareEntries = (a: ListedEntry, b: ListedEntry) => {
    if (recent && !recentSorted) return 0;
    if (searchQuery && !keywordView && sortKey === 'name' && !descending) return 0;
    if (a.folder !== b.folder) return Number(b.folder) - Number(a.folder);
    let order = 0;
    if (sortKey === 'date') order = (a.registered_at ?? '').localeCompare(b.registered_at ?? '');
    if (sortKey === 'size') order = (a.size ?? -1) - (b.size ?? -1);
    if (sortKey === 'format') order = fileType(a).localeCompare(fileType(b), 'ko');
    if (sortKey === 'category') order = catalogLabel(a.document_type).localeCompare(catalogLabel(b.document_type), 'ko');
    if (sortKey === 'project') order = (a.project ?? '').localeCompare(b.project ?? '', 'ko');
    return (descending ? -1 : 1) * (order || a.name.localeCompare(b.name, 'ko', { numeric: true }));
  };
  const visible = (keywordView && !searchQuery ? [] : results).filter(acceptEntry).sort(compareEntries);
  const detailRows = visible.filter((item) => !item.svnOnly);
  const detailIndex = detailRows.findIndex((item) => item.id === inspectedId);
  const chosen = visible.filter((item) => selected.includes(item.id));
  function noteCount(item: Folder['entries'][number]) {
    return item.note_count ?? 0;
  }
  function updateNoteCount(id: string, count: number) {
    const update = (entries: Folder['entries']) =>
      entries.map((item) => (item.id === id ? { ...item, note_count: count } : item));
    setFolder((previous) => ({ ...previous, entries: update(previous.entries) }));
    setRemote((previous) => previous && { ...previous, items: update(previous.items) });
    if (searchQuery) setRevision((previous) => previous + 1);
  }
  function inspect(item: DriveItem, tab: 'info' | 'notes' = 'info') {
    setInspectedId(item.id);
    setDetailsTab(tab);
    setDetails(true);
  }

  const linked = folder.current.svn ? { ...folder.current, svn: folder.current.svn, prefix: '' } : folder.current.svnAncestor;
  const svnScope =
    active && teamFolder && !recent && writable && !designPreview && linked
      ? { accountId, id: linked.id, name: linked.name, repository: linked.svn.repository, prefix: linked.prefix }
      : undefined;
  const firstQuestion = !keywordView && (questionFile || shownFolder.id === initial.current.id) && (
    <FirstQuestion
      overlay={teamFolder}
      key={questionFile}
      fileId={questionFile}
      reveal={questionReveal}
      clear={() => showQuestion('')}
    />
  );
  const itemTypeControls = (
    <DriveTypes value={['전체', '폴더', '파일'].indexOf(filter)} onChange={(i) => setFilter(['전체', '폴더', '파일'][i])} />
  );
  return {
    teamView,
    mode,
    recent,
    writable,
    busy,
    setDragging,
    upload,
    active,
    teamFolder,
    folderLoading,
    searchQuery,
    current,
    revision,
    folder,
    preview,
    previewScope,
    roots,
    catalogFilter,
    currentProject,
    openPreview,
    svnScope,
    setRevision,
    read,
    setFolder,
    setError,
    keywordView,
    canPurge,
    teamWritable,
    setManaged,
    notify,
    onMode,
    folderHeading,
    navigation: {
      active,
      mode,
      current,
      revision,
      setRevision,
      folder,
      setFolder,
      teamView,
      teamFolder,
      teamWritable,
      writable,
      createAllowed,
      updateAllowed,
      allowItem,
      keywordView,
      shownFolder,
      shownTrail,
      trail,
      setTrail,
      roots,
      linked,
      folderLoading,
      read,
      navigate,
      onSelectRoot,
    },
    display: {
      label,
      localizedUi,
      showWorkspaceImage,
      personalPreview,
      accountId,
      firstQuestion,
      searchFolder,
      connectionTrigger,
      tab,
      changeTab,
      folderHeading,
      canClassify,
      moreActions,
      notify,
      busy,
      error,
      setError,
      progress,
      perform,
    },
    filters: {
      catalogFilter,
      setCatalogFilter,
      currentProject,
      setProjectFilter,
      projects,
      itemTypeControls,
      searchQuery,
      searchScope,
      setSearchScope,
      keywordRoot,
      setKeywordRoot,
      previewLocations,
      setTopicPair,
      setExplorerKeyword,
      scopedFolder,
      topicScope,
      setTopicScope,
      keywordFilter,
      relatedKey,
      selectTopic,
      pairScope,
      filtersOpen,
      setFiltersOpen,
      filterPanelId,
      filter,
      setFilter,
      query,
      setQuery,
      keyword,
      setKeyword,
      shownTopic,
      appliedFilterCount,
      remote,
      setRemote,
    },
    listing: {
      recent,
      recentState,
      recentKey,
      recentFiles,
      recentFormat,
      setRecentFormat,
      setRecentSorted,
      sortKey,
      setSort,
      descending,
      setDescending,
      grid,
      chooseView,
      desktopList,
      visible,
      acceptEntry,
      compareEntries,
      selectionKey,
      selecting,
      setSelecting,
      selected,
      setSelected,
      chosen,
    },
    actions: {
      requesting,
      requested,
      enqueueCatalog,
      showBatch,
      setShowBatch,
      copyParent,
      setCopyParent,
      importParent,
      setImportParent,
      fileImport,
      setFileImport,
      setName,
      name,
      dialog,
      dragging,
      uploadAllowed,
      uploadHint,
      upload,
      uploadState,
      uploadPercent,
      uploadStep,
      setUploadState,
      picker,
      failedUpload,
      setFailedUpload,
    },
    detailsPane: {
      details,
      setDetails,
      detailsTab,
      setDetailsTab,
      inspectedId,
      setInspectedId,
      inspect,
      detailRows,
      detailIndex,
      noteCount,
      updateNoteCount,
      preview,
      previewDetails,
      setPreviewDetails,
      openPreview,
      closePreview,
      fileInformation,
      setFileInformation,
      showQuestion,
    },
    entries: {
      managed,
      setManaged,
      initialAction,
      setInitialAction,
      sharing,
      setSharing,
      context,
      setContext,
      move,
      setMove,
      moveFrom,
      setMoveFrom,
      dragStart,
      endDrag,
      dropTarget,
    },
  };
}

export type BrowserState = ReturnType<typeof useBrowserState>;
