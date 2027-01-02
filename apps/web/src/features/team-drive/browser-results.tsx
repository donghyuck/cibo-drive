import { FileCards } from './file-cards';
import { DetailNavigation, PagedRows } from '../workspace/list-controls';
import { UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { SvnFileCommit, SvnListing, SvnRemoteEntry, SvnItemPull } from '../svn/svn-commit';
import { NotebookText } from 'lucide-react';
import { TeamDocumentDetails } from './team-document-details';
import { listFileInfoId } from './file-information';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { type ReactNode, type HTMLAttributes } from 'react';
import { Info, FolderInput, Ellipsis, Folder as FolderIcon, Search } from 'lucide-react';
import { EmptyTeamFolder } from './empty-team-folder';
import { FileTable } from './file-table';

import type { Folder } from '../../folder';
import type { BrowserState } from './use-browser-state';

export function BrowserResults({ state }: { state: BrowserState }) {
  const {
    navigation: {
      active,
      current,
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
    display: { label, localizedUi, accountId, canClassify, busy, setError },
    filters: { catalogFilter, currentProject, searchQuery, filter, setFilter, setQuery, setKeyword, appliedFilterCount, remote },
    listing: {
      recent,
      recentState,
      recentKey,
      sortKey,
      setSort,
      descending,
      grid,
      desktopList,
      visible,
      acceptEntry,
      compareEntries,
      selectionKey,
      selecting,
      selected,
      setSelected,
      chosen,
    },
    actions: { requesting, uploadAllowed, picker },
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
      openPreview,
      fileInformation,
      setFileInformation,
    },
    entries: { setManaged, context, setContext, setMoveFrom, dragStart, endDrag, dropTarget },
  } = state;
  function noteAction(item: Folder['entries'][number]) {
    if (item.folder) return <SvnItemPull item={item} />;
    const count = noteCount(item);
    return teamView && !item.folder && count > 0 ? (
      <button
        type="button"
        className="file-note-button"
        aria-label={item.name + localizedUi('ui.document-notes-3') + count + localizedUi('ui.items-open')}
        title={localizedUi('ui.document-notes-4') + count + localizedUi('ui.items-2')}
        onClick={() => inspect(item, 'notes')}
      >
        <NotebookText size={18} strokeWidth={1.75} aria-hidden />
      </button>
    ) : null;
  }
  function rowBindings(item: Folder['entries'][number]): HTMLAttributes<HTMLElement> {
    if (item.svnOnly) return { 'data-svn-only': 'true' } as HTMLAttributes<HTMLElement>;
    return {
      ...{
        'data-inspected': (details && inspectedId === item.id) || undefined,
        'data-selected': context?.item.id === item.id || undefined,
        'data-catalog-selected': ((teamView || selecting) && selected.includes(item.id)) || undefined,
      },
      onContextMenu: (event) => {
        event.preventDefault();
        setContext({ item, point: { x: event.clientX, y: event.clientY } });
      },
      onKeyDown: (event) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        setContext({ item, point: { x: box.left + 24, y: box.top + 12 } });
      },
      ...(item.folder ? dropTarget(item.id, [...trail.map((part) => part.name), item.name].join(' / ')) : {}),
    };
  }
  function entryButton(item: Folder['entries'][number], body: ReactNode) {
    if (item.svnOnly) return <SvnRemoteEntry item={item}>{body}</SvnRemoteEntry>;
    return (
      <>
        <button
          draggable={writable && !busy}
          onDragStart={(event) => dragStart(event, item)}
          onDragEnd={endDrag}
          disabled={item.folder && busy}
          aria-label={item.folder ? (item.location?.length ? item.name : undefined) : item.name + localizedUi('ui.preview-2')}
          aria-description={
            item.svn
              ? label('SVN 연결 폴더', 'SVN-linked folder')
              : !teamView && !item.folder && item.keywords?.length
                ? '핵심 키워드 ' + item.keywords.slice(0, 3).join(', ')
                : undefined
          }
          onClick={() => {
            if (item.folder) navigate(item.id, item);
            else if (teamView && details) inspect(item);
            else openPreview(item);
          }}
        >
          {body}
        </button>
        {!grid && !item.folder && !searchQuery && <SvnFileCommit items={[item]} row />}
      </>
    );
  }
  function selectionControl(item: Folder['entries'][number]) {
    if (item.svnOnly || (!teamView && item.folder)) return null;
    const checked = selected.includes(item.id);
    return (
      <input
        className="catalog-select-file"
        type="checkbox"
        aria-label={item.name + (teamView ? localizedUi('ui.select-3') : localizedUi('ui.select-for-reprocessing'))}
        checked={checked}
        disabled={requesting || (!teamView && selected.length >= 30 && !checked)}
        onChange={(event) => {
          const next = event.currentTarget.checked;
          setInspectedId(undefined);
          setSelected((previous) => (next ? [...previous, item.id] : previous.filter((id) => id !== item.id)));
        }}
      />
    );
  }
  function entryActions(item: Folder['entries'][number]) {
    if (item.svnOnly) return item.folder ? null : <SvnItemPull item={item} />;
    if (teamView)
      return (
        <span className="item-menu">
          <button
            type="button"
            className="quick-info"
            aria-label={label(item.name + ' 정보 보기', 'Show information for ' + item.name)}
            onClick={() => inspect(item)}
          >
            <Info size={16} />
          </button>
          <button
            type="button"
            className="icon"
            aria-haspopup="dialog"
            aria-label={item.name + localizedUi('ui.actions-2')}
            title={localizedUi('ui.item-actions')}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setContext({ item, point: { x: r.left, y: r.bottom } });
            }}
          >
            <Ellipsis />
          </button>
        </span>
      );

    return writable || !item.folder ? (
      <span className="item-menu">
        {!item.folder && (
          <button
            className="icon file-info-trigger"
            aria-label={item.name + ' ' + label('정보', 'information')}
            title={label('파일 정보', 'File information')}
            aria-haspopup="dialog"
            aria-expanded={fileInformation?.file.id === item.id}
            aria-controls={fileInformation?.file.id === item.id ? listFileInfoId : undefined}
            onClick={(event) => {
              const anchor = event.currentTarget;
              setFileInformation((previous) => (previous?.file.id === item.id ? null : { file: item, anchor }));
            }}
          >
            <Info aria-hidden="true" />
          </button>
        )}
        {writable && !item.folder && (
          <button
            className="icon quick-move"
            aria-label={item.name + localizedUi('ui.move-to-folder-2')}
            title={localizedUi('ui.move-to-folder')}
            onClick={() => {
              setMoveFrom(item.parent_id ?? current.id);
              setManaged(item);
            }}
          >
            <FolderInput />
            <span>
              <LocalizedUiText id="ui.move" />
            </span>
          </button>
        )}
        {writable && (
          <button
            className="icon"
            aria-label={item.name + localizedUi('ui.manage')}
            title={localizedUi('ui.manage-items-2')}
            onClick={() => setManaged(item)}
          >
            <Ellipsis />
          </button>
        )}
      </span>
    ) : null;
  }
  return (
    <>
      <div className={teamView ? 'td-list-split' : undefined}>
        <div className={teamView ? 'td-results' : undefined}>
          <SvnListing
            rows={visible}
            include={!recent && !folderLoading && !searchQuery && !catalogFilter && !currentProject}
            accept={acceptEntry}
            compare={compareEntries}
          >
            {(listed) => (
              <PagedRows
                inspectedId={details ? inspectedId : undefined}
                rows={listed}
                scope={JSON.stringify([selectionKey, sortKey, descending])}
              >
                {(pageRows) => {
                  const ids = pageRows.filter((item) => !item.svnOnly).map((item) => item.id);
                  const picked = ids.filter((id) => selected.includes(id)).length;
                  function checkPage(on: boolean) {
                    setInspectedId(undefined);
                    setSelected((previous) =>
                      on ? [...new Set([...previous, ...ids])] : previous.filter((id) => !ids.includes(id)),
                    );
                  }
                  return (
                    <>
                      {active &&
                        teamFolder &&
                        !recent &&
                        writable &&
                        current.parent_id &&
                        !listed.length &&
                        !folderLoading &&
                        !searchQuery &&
                        !appliedFilterCount && (
                          <EmptyTeamFolder
                            key={accountId + ':' + current.id}
                            folderId={current.id}
                            linked={!!linked}
                            updated={() => {
                              void read(current.id)
                                .then((next) => setFolder((previous) => (previous.current.id === current.id ? next : previous)))
                                .catch((reason) => setError(reason.message));
                            }}
                            empty={!folder.entries.length}
                            busy={busy}
                            upload={() => picker.current?.click()}
                          />
                        )}
                      {recent && recentState?.key === recentKey && recentState.error ? (
                        <p role="alert">{recentState.error}</p>
                      ) : folderLoading ||
                        (recent && recentState?.key !== recentKey) ||
                        (searchQuery && remote?.query !== searchQuery) ? (
                        <ContentSkeleton
                          layout={grid ? 'grid' : 'list'}
                          label={
                            folderLoading
                              ? label('폴더를 불러오는 중…', 'Loading folder…')
                              : label('파일을 찾고 있습니다…', 'Finding files…')
                          }
                        />
                      ) : searchQuery && remote?.error ? (
                        <p role="alert">{remote.error}</p>
                      ) : keywordView && !searchQuery ? null : listed.length > 0 ? (
                        !grid && desktopList ? (
                          <FileTable
                            rows={pageRows}
                            sortKey={sortKey}
                            descending={descending}
                            writable={writable}
                            team={teamView}
                            selectAll={
                              teamView ? (
                                <input
                                  type="checkbox"
                                  aria-label={localizedUi('ui.select-all')}
                                  checked={ids.length > 0 && picked === ids.length}
                                  disabled={!ids.length}
                                  ref={(node) => {
                                    if (node) node.indeterminate = picked > 0 && picked < ids.length;
                                  }}
                                  onChange={(e) => checkPage(e.target.checked)}
                                />
                              ) : undefined
                            }
                            selection={teamView || selecting ? selectionControl : undefined}
                            sort={setSort}
                            rowProps={rowBindings}
                            open={entryButton}
                            noteAction={noteAction}
                            actions={entryActions}
                          />
                        ) : (
                          <FileCards
                            {...{
                              pageRows,
                              grid,
                              teamView,
                              selecting,
                              teamFolder,
                              writable,
                              searchQuery,
                              selected,
                              setSelected,
                              setInspectedId,
                              rowBindings,
                              selectionControl,
                              entryButton,
                              noteAction,
                              entryActions,
                            }}
                          />
                        )
                      ) : recent ? (
                        <p role="status">{label('이 위치에서 최근에 연 파일이 없습니다.', 'No recent files here.')}</p>
                      ) : teamFolder &&
                        !recent &&
                        writable &&
                        current.parent_id &&
                        !folder.entries.length &&
                        !searchQuery &&
                        !appliedFilterCount ? null : (
                        <div className="empty">
                          <span className="empty-icon">{searchQuery ? <Search /> : <FolderIcon />}</span>
                          <h2>
                            {searchQuery
                              ? label('검색 결과가 없습니다', 'No matching files')
                              : filter === '전체'
                                ? localizedUi('ui.folder-is-empty')
                                : filter + localizedUi('ui.no-items')}
                          </h2>
                          {searchQuery ? (
                            <button
                              onClick={() => {
                                setQuery('');
                                setKeyword('');
                              }}
                            >
                              {label('검색어 지우기', 'Clear search')}
                            </button>
                          ) : filter !== '전체' ? (
                            <button onClick={() => setFilter('전체')}>
                              <LocalizedUiText id="ui.view-all" />
                            </button>
                          ) : (
                            writable && (
                              <p>
                                <LocalizedUiText id="ui.drop-files-here-or-upload-them" />
                              </p>
                            )
                          )}
                        </div>
                      )}
                    </>
                  );
                }}
              </PagedRows>
            )}
          </SvnListing>
        </div>
        {teamView && details && (!keywordView || searchQuery) && (
          <TeamDocumentDetails
            navigation={
              detailIndex >= 0 && (
                <>
                  <DetailNavigation
                    index={detailIndex}
                    count={detailRows.length}
                    select={(index) => inspect(detailRows[index])}
                  />
                  <button
                    type="button"
                    className="inspector-open"
                    onClick={() => {
                      const entry = detailRows[detailIndex];
                      if (entry.folder) navigate(entry.id, entry);
                      else openPreview(entry);
                    }}
                  >
                    {detailRows[detailIndex].folder ? label('폴더 열기', 'Open folder') : label('크게 보기', 'Expand')}
                  </button>
                </>
              )
            }
            uploadAllowed={uploadAllowed}
            updated={() => {
              setRevision((n) => n + 1);
              void read(current.id)
                .then((next) => setFolder((old) => (old.current.id === current.id ? next : old)))
                .catch((reason) => setError(reason.message));
            }}
            currentFolder={teamFolder && !folderLoading ? folder.current : undefined}
            tab={detailsTab}
            setTab={setDetailsTab}
            noteCount={noteCount}
            onNotesChanged={updateNoteCount}
            accountId={accountId}
            writable={writable}
            admin={canClassify}
            selected={folderLoading ? [] : inspectedId ? visible.filter((i) => i.id === inspectedId) : chosen}
            location={shownTrail.map((p) => p.name).join(' / ')}
            close={() => setDetails(false)}
          />
        )}
      </div>
    </>
  );
}
