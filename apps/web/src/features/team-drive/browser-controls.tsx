import { Dropdown } from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { DriveCopy } from './drive-copy';
import { RepositoryFileImport } from '../workspace/repository-file-import';
import { CurrentLabels } from './drive-labels';
import { SvnBar } from '../svn/svn-commit';
import { TeamSelectionActions } from './team-selection-actions';
import { UploadProgressButton } from './upload-progress-button';
import { KeywordExplorer } from '../search/keyword-explorer';
import { LoadingStatus } from '../workspace/loading-status';
import { BibliographyBatch } from '../workspace/bibliography-batch';
import { CatalogOptions } from '../workspace/catalog-fields';
import { Upload } from 'lucide-react';
import { ImportRepositoryDialog } from './empty-team-folder';
import { UploadFeedback } from './upload-feedback';
import { DriveDisplay, DriveSearch } from '../workspace/drive-header';
import { fileType } from './file-table';

import { designPreview } from '../../shared/preferences';
import type { BrowserState } from './use-browser-state';

export function BrowserControls({ state }: { state: BrowserState }) {
  const {
    navigation: {
      active,
      current,
      revision,
      setRevision,
      folder,
      setFolder,
      teamView,
      teamFolder,
      writable,
      keywordView,
      shownTrail,
      trail,
      linked,
      folderLoading,
      read,
      navigate,
    },
    display: { label, localizedUi, firstQuestion, canClassify, notify, busy, error, setError, progress, perform },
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
      visible,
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
    detailsPane: { details, setDetails, setDetailsTab, setInspectedId, openPreview },
    entries: { setSharing },
  } = state;
  return (
    <>
      <CurrentLabels />
      {!folderLoading && <SvnBar />}
      {writable && !keywordView && (
        <div className="upload-zone" data-dragging={dragging || undefined}>
          <Upload aria-hidden />
          <span>{label('이곳에 파일 놓기', 'Drop files here')}</span>
          <button
            className="primary"
            type="button"
            aria-describedby="upload-hint"
            disabled={busy}
            onClick={() => picker.current?.click()}
          >
            {label('파일 선택', 'Choose files')}
          </button>
          <small id="upload-hint">{uploadHint}</small>
        </div>
      )}
      {keywordView && active && (
        <KeywordExplorer
          teamScope={
            designPreview
              ? {
                  selected: keywordRoot,
                  roots: previewLocations.filter((root) => !root.personal),
                  onChange: (id) => {
                    setKeywordRoot(id);
                    setTopicPair(undefined);
                    setExplorerKeyword('');
                  },
                }
              : undefined
          }
          folderId={scopedFolder}
          revision={revision}
          folderName={current.name}
          scope={topicScope}
          onScopeChange={(scope) => {
            setTopicPair(undefined);
            setTopicScope(scope);
          }}
          selected={keywordFilter}
          paired={relatedKey}
          onSelect={selectTopic}
          onPair={(label) => setTopicPair(label ? { scope: pairScope, label } : undefined)}
        />
      )}
      {(!keywordView || searchQuery) && (
        <div className="tools drive-controls workspace-action-bar" data-filters-open={filtersOpen}>
          {keywordView && (
            <div className="keyword-results-heading">
              <h2 id="keyword-results-title">{label('관련 문서', 'Related documents')}</h2>
              <p role="status">
                {remote?.query === searchQuery && !remote.error
                  ? label(
                      `‘${shownTopic}’ · 표시된 파일 ${visible.length}개`,
                      `“${shownTopic}” · ${visible.length} ${visible.length === 1 ? 'file' : 'files'} shown`,
                    )
                  : shownTopic}
              </p>
            </div>
          )}
          {teamView && !folderLoading && chosen.length ? (
            <div className="file-search-controls td-action-slot">
              <TeamSelectionActions
                share={setSharing}
                key={chosen.map((i) => i.id).join(',')}
                items={chosen}
                writable={writable}
                reprocess={canClassify && !requesting && !requested.length ? enqueueCatalog : undefined}
                clear={() => setSelected([])}
                open={(item) => (item.folder ? navigate(item.id, item) : openPreview(item))}
                folderId={current.id}
                rootId={trail[0].id}
                refresh={() => {
                  setRevision((n) => n + 1);
                  return read(current.id).then((updated) =>
                    setFolder((previous) => (previous.current.id === updated.current.id ? updated : previous)),
                  );
                }}
                notify={(message) => notify({ message })}
              />
            </div>
          ) : (
            !keywordView && (
              <div className="file-search-controls">
                {teamView && itemTypeControls}
                <DriveSearch
                  value={query}
                  onChange={setQuery}
                  expanded={filtersOpen}
                  toggle={() => setFiltersOpen(!filtersOpen)}
                  controls={filterPanelId}
                  count={recent ? Number(!!recentFormat) : appliedFilterCount}
                />
              </div>
            )
          )}
          {!keywordView && (
            <div className="drive-filter-fields" id={filterPanelId}>
              {!recent && (
                <Dropdown
                  className="form-select drive-search-scope"
                  id={filterPanelId + '-scope'}
                  aria-label={label('파일 검색 범위', 'File search scope')}
                  value={searchScope}
                  onChange={(event) => setSearchScope(event.currentTarget.value === 'space' ? 'space' : 'folder')}
                >
                  <option value="folder">{label('현재 폴더와 하위 폴더', 'This folder and subfolders')}</option>
                  <option value="space">{label('팀 전체', 'Entire workspace')}</option>
                </Dropdown>
              )}
              {!teamView && itemTypeControls}
              {recent ? (
                <Dropdown
                  className="form-select"
                  aria-label={label('파일 형식', 'File format')}
                  value={recentFormat}
                  onChange={(e) => setRecentFormat(e.target.value)}
                >
                  <option value="">{label('모든 형식', 'All formats')}</option>
                  {[...new Set(recentFiles.map(fileType))].sort().map((f) => (
                    <option key={f}>{f}</option>
                  ))}
                </Dropdown>
              ) : (
                <div className="catalog-filters">
                  <input
                    className="plain-search-input"
                    aria-label={label('핵심 키워드', 'Keywords')}
                    placeholder={label('핵심 키워드', 'Keywords')}
                    value={keyword}
                    maxLength={48}
                    onChange={(event) => setKeyword(event.target.value)}
                  />
                  <Dropdown
                    className="form-select"
                    aria-label={label('자료 유형', 'Document type')}
                    value={catalogFilter}
                    onChange={(e) => setCatalogFilter(e.target.value)}
                  >
                    <option value="">{label('모든 자료 유형', 'All document types')}</option>
                    <CatalogOptions activeOnly />
                  </Dropdown>
                  {(projects.length > 0 || currentProject) && (
                    <Dropdown
                      className="form-select"
                      aria-label={label('프로젝트 필터', 'Project filter')}
                      value={currentProject}
                      onChange={(e) => setProjectFilter(e.target.value)}
                    >
                      <option value="">{label('모든 프로젝트', 'All projects')}</option>
                      {[...new Set(currentProject ? [currentProject, ...projects] : projects)].map((project) => (
                        <option key={project}>{project}</option>
                      ))}
                    </Dropdown>
                  )}
                </div>
              )}
              {canClassify && !teamView && (
                <div className="catalog-reprocess">
                  <button
                    type="button"
                    aria-pressed={selecting}
                    disabled={requesting || requested.length > 0}
                    onClick={() => {
                      setSelecting(!selecting);
                      setSelected([]);
                    }}
                  >
                    {selecting ? localizedUi('ui.deselect') : label('재추출할 파일 선택', 'Select files to re-extract')}
                  </button>
                  {requested.length > 0 && (
                    <LoadingStatus>
                      {requested.length}
                      <LocalizedUiText id="ui.documents-reprocessing" englishLeadingSpace />
                    </LoadingStatus>
                  )}
                  {selecting && (
                    <button
                      type="button"
                      disabled={!selected.length || requesting}
                      onClick={() => {
                        void enqueueCatalog(selected).catch((error) => setError(error.message));
                      }}
                    >
                      {label(
                        `선택한 ${selected.length}개 문서 정보·키워드 재추출`,
                        `Re-extract metadata and keywords for ${selected.length} selected`,
                      )}
                    </button>
                  )}
                  {!selecting && (
                    <button type="button" disabled={requesting || requested.length > 0} onClick={() => setShowBatch(true)}>
                      {label('형식별 서지 재처리', 'Reprocess bibliography by format')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <DriveDisplay
            catalog
            disabled={busy}
            refresh={() =>
              void perform(async () => {
                if (keywordView) setRemote(undefined);
                else setFolder(await read(current.id));
                setRevision((n) => n + 1);
              })
            }
            id={keywordView ? undefined : filterPanelId + '-sort'}
            sortKey={sortKey}
            sort={setSort}
            descending={descending}
            reverse={() => {
              setRecentSorted(true);
              setDescending(!descending);
            }}
            grid={grid}
            layout={(layout) => chooseView(layout === 'grid')}
            details={teamView ? details : undefined}
            toggleDetails={() => {
              setInspectedId(undefined);
              setDetailsTab('info');
              setDetails(!details);
            }}
          >
            {!keywordView && writable && (!teamView || uploadState === 'pending') && (
              <UploadProgressButton
                state={uploadState === 'failed' ? 'idle' : uploadState}
                disabled={busy}
                title={uploadHint}
                onClick={() => picker.current?.click()}
              />
            )}
          </DriveDisplay>
          {designPreview && !keywordView && (
            <div className="sticky-drive-path" title={shownTrail.map((part) => part.name).join(' / ')}>
              {shownTrail.map((part) => part.name).join(' / ')}
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert">
          <UiMessage text={error} />
        </p>
      )}
      {canClassify && !keywordView && showBatch && (
        <BibliographyBatch close={() => setShowBatch(false)} enqueue={enqueueCatalog} />
      )}
      {!keywordView && (
        <UploadFeedback
          step={uploadStep}
          failure={failedUpload}
          progress={uploadPercent}
          busy={uploadState === 'pending'}
          retry={() => {
            if (failedUpload)
              upload(
                failedUpload.issues.map((issue) => issue.file),
                failedUpload.parent,
                failedUpload.target,
              );
          }}
          dismiss={() => {
            setFailedUpload(null);
            setUploadState('idle');
          }}
        />
      )}
      {active && teamFolder && writable && !linked && copyParent === current.id && (
        <DriveCopy
          parent={current.id}
          title={trail.map((i) => i.name).join(' / ') || current.name}
          files={folder.entries}
          canImport={uploadAllowed}
          close={() => setCopyParent('')}
          done={(name) => {
            setCopyParent('');
            notify({ message: label('복사 완료 · ', 'Copied · ') + name });
            setRevision((n) => n + 1);
            void read(current.id)
              .then((next) => setFolder((old) => (old.current.id === current.id ? next : old)))
              .catch((e) => setError(e.message));
          }}
        />
      )}
      {active && teamFolder && uploadAllowed && !linked && fileImport === current.id && (
        <RepositoryFileImport
          parent={current.id}
          destination={trail.map((part) => part.name).join(' / ') || current.name}
          close={() => setFileImport(null)}
          updated={(count) => {
            notify({ message: count + '개 파일을 가져왔습니다.' });
            setQuery('');
            setFilter('전체');
            setRevision((n) => n + 1);
            void read(current.id)
              .then((next) => setFolder((previous) => (previous.current.id === current.id ? next : previous)))
              .catch((reason) => setError(reason.message));
          }}
        />
      )}
      {active && teamFolder && writable && !linked && !folderLoading && importParent === current.id && (
        <ImportRepositoryDialog
          folderId={current.id}
          close={() => setImportParent(null)}
          complete={() => {
            setImportParent(null);
            notify({
              message: label('현재 위치에 폴더를 만들고 외부 저장소를 연결했습니다.', 'Created and connected the folder here.'),
            });
            void read(current.id)
              .then((next) => setFolder((previous) => (previous.current.id === current.id ? next : previous)))
              .catch((reason) => setError(reason.message));
          }}
        />
      )}
      {!teamView && firstQuestion}
      {busy && !folderLoading && uploadState !== 'pending' && (
        <LoadingStatus>{progress || localizedUi('ui.processing-file')}</LoadingStatus>
      )}
    </>
  );
}
