import { Dropdown } from '../../shared/ui/ui-controls';
import { UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { LabelButton } from './drive-labels';
import { TeamDrivePicker } from './team-drive-picker';
import { PathPicker } from './path-picker';
import {
  FolderInput,
  Link2,
  Ellipsis,
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  Home,
  ArrowUp,
  Search,
  Upload,
} from 'lucide-react';
import { DriveHeader } from '../workspace/drive-header';

import { designPreview } from '../../shared/preferences';
import type { BrowserState } from './use-browser-state';

export function BrowserHeader({ state }: { state: BrowserState }) {
  const {
    navigation: {
      mode,
      current,
      folder,
      teamFolder,
      writable,
      createAllowed,
      keywordView,
      shownFolder,
      shownTrail,
      trail,
      roots,
      linked,
      folderLoading,
      navigate,
      onSelectRoot,
    },
    display: {
      label,
      localizedUi,
      showWorkspaceImage,
      personalPreview,
      firstQuestion,
      searchFolder,
      connectionTrigger,
      tab,
      changeTab,
      folderHeading,
      canClassify,
      moreActions,
      busy,
      setError,
    },
    filters: { searchQuery },
    listing: { recent },
    actions: {
      requesting,
      requested,
      setShowBatch,
      setCopyParent,
      setImportParent,
      setFileImport,
      setName,
      dialog,
      uploadAllowed,
      upload,
      picker,
    },
    entries: { dropTarget },
  } = state;
  return (
    <>
      {(!keywordView || shownFolder.parent_id) && (
        <DriveHeader
          scene={showWorkspaceImage ? (personalPreview ? 'keywords' : 'drive') : undefined}
          root={shownFolder.parent_id === null}
          path={
            <>
              {!teamFolder && !designPreview && mode === 'files' && roots.length > 1 && (
                <label className="drive-root-picker">
                  <span>{label('저장소', 'Storage')}</span>
                  <Dropdown
                    className="form-select"
                    value={trail[0].id}
                    disabled={busy}
                    onChange={(event) => onSelectRoot(event.target.value)}
                  >
                    {roots.map((root) => (
                      <option key={root.id} value={root.id}>
                        {root.name}
                      </option>
                    ))}
                  </Dropdown>
                </label>
              )}
              <nav className="crumbs" aria-label={label('폴더 경로', 'Folder path')}>
                <button
                  className="path-shortcut"
                  disabled={busy || !current.parent_id}
                  onClick={() => navigate(trail[0].id)}
                  {...dropTarget(trail[0].id, trail[0].name)}
                >
                  <Home />
                  {label('최상위로', 'Go to root')}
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
                  <ArrowUp />
                  {label('한 단계 위로', 'Go up one level')}
                </button>
                <span className="crumb-divider" aria-hidden="true">
                  {designPreview ? null : '/'}
                </span>
                {shownTrail.map((part, i) => (
                  <span key={part.id}>
                    {i > 0 && <ChevronRight size={14} />}{' '}
                    {teamFolder && i === 0 && roots.some((root) => root.id === part.id) ? (
                      <TeamDrivePicker roots={roots} current={part.id} disabled={busy} choose={onSelectRoot} />
                    ) : i === shownTrail.length - 1 ? (
                      teamFolder ? (
                        <PathPicker
                          name={part.name}
                          ancestors={shownTrail.slice(0, -1).reverse()}
                          childrenFolders={folderLoading ? [] : folder.entries.filter((item) => item.folder)}
                          navigate={navigate}
                          disabled={folderLoading}
                        />
                      ) : (
                        <span aria-current="page">{part.name}</span>
                      )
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
            </>
          }
          guide={teamFolder && firstQuestion}
          heading={
            !keywordView && (
              <div className="folder-heading">
                <span className="folder-heading-icon">
                  <FolderIcon aria-hidden="true" />
                </span>
                <div>
                  <h1 ref={folderHeading} tabIndex={-1}>
                    {shownFolder.name}
                  </h1>
                  <p aria-hidden={folderLoading || undefined} style={folderLoading ? { visibility: 'hidden' } : undefined}>
                    {label('폴더', 'Folders')} {folder.entries.filter((i) => i.folder).length}
                    {label('개', '')} <span>·</span> {label('파일', 'Files')} {folder.entries.filter((i) => !i.folder).length}
                    {label('개', '')}
                  </p>
                </div>
              </div>
            )
          }
          actions={
            teamFolder
              ? {
                  tab,
                  changeTab,
                  readOnly: !writable,
                  connection: connectionTrigger,
                  extra: (
                    <>
                      <button
                        type="button"
                        className="drive-knowledge"
                        aria-label={label('지식검색', 'Knowledge search')}
                        disabled={folderLoading}
                        onClick={() => searchFolder?.(current.id)}
                      >
                        <Search size={15} />
                        <span>{label('지식검색', 'Knowledge search')}</span>
                      </button>
                      {(canClassify || (!folderLoading && !recent && !designPreview && !searchQuery)) && (
                        <>
                          <button
                            type="button"
                            ref={moreActions.trigger}
                            popoverTarget={moreActions.id}
                            aria-expanded={moreActions.open}
                            aria-controls={moreActions.id}
                            aria-label={localizedUi('ui.more-actions')}
                            title={localizedUi('ui.more-actions')}
                            className="td-more-trigger"
                          >
                            <Ellipsis size={18} />
                          </button>
                          <div
                            ref={moreActions.panel}
                            id={moreActions.id}
                            popover="auto"
                            role="group"
                            aria-label={localizedUi('ui.more-actions-menu')}
                            className="td-more-menu"
                            onToggle={(e) => moreActions.setOpen(e.newState === 'open')}
                          >
                            <LabelButton menu close={moreActions.close} />
                            {writable && !linked && !folderLoading && !recent && !designPreview && !searchQuery && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  moreActions.close();
                                  setCopyParent(current.id);
                                }}
                              >
                                <FolderInput size={16} />
                                {label('드라이브 간 복사', 'Copy between drives')}
                              </button>
                            )}
                            {writable && !linked && !folderLoading && !recent && !searchQuery && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  moreActions.close();
                                  setImportParent(current.id);
                                }}
                              >
                                <Link2 size={16} />
                                {label('SVN 동기화 폴더 연결', 'Connect SVN sync folder')}
                              </button>
                            )}
                            {canClassify && (
                              <button
                                type="button"
                                disabled={requesting || requested.length > 0}
                                onClick={() => {
                                  moreActions.close();
                                  setShowBatch(true);
                                }}
                              >
                                <LocalizedUiText id="ui.reprocess-bibliography-by-format" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </>
                  ),
                  create: createAllowed && (
                    <>
                      <button
                        disabled={folderLoading}
                        onClick={(e) => {
                          e.currentTarget.closest('details')?.removeAttribute('open');
                          setName('');
                          setError('');
                          dialog.current?.showModal();
                        }}
                      >
                        <FolderPlus size={16} />
                        {label('새 폴더', 'New folder')}
                      </button>
                      <button
                        disabled={!uploadAllowed || busy}
                        onClick={(e) => {
                          e.currentTarget.closest('details')?.removeAttribute('open');
                          picker.current?.click();
                        }}
                      >
                        <Upload size={16} />
                        {label('파일 올리기', 'Upload files')}
                      </button>
                      {!linked && !folderLoading && !designPreview && (
                        <button
                          type="button"
                          disabled={busy || !uploadAllowed}
                          onClick={(e) => {
                            e.currentTarget.closest('details')?.removeAttribute('open');
                            setFileImport(current.id);
                          }}
                        >
                          <FolderInput size={16} />
                          {label('파일 가져오기', 'Import files')}
                        </button>
                      )}
                    </>
                  ),
                }
              : undefined
          }
        >
          {!keywordView && (
            <div className="actions drive-heading-actions">
              {writable && !keywordView && (
                <>
                  {designPreview && (
                    <button onClick={() => searchFolder?.(current.id)}>
                      <LocalizedUiText id="ui.search-this-folder" />
                    </button>
                  )}
                  <button
                    disabled={busy}
                    onClick={() => {
                      setName('');
                      setError('');
                      dialog.current?.showModal();
                    }}
                  >
                    <FolderPlus />
                    {label('새 폴더', 'New folder')}
                  </button>
                  <input
                    hidden
                    ref={picker}
                    disabled={busy || !uploadAllowed}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.pptx,.txt,.md,.epub,.xlsx,.xlsm,.csv,.hwpx"
                    aria-label={label('업로드할 파일', 'Files to upload')}
                    aria-describedby="upload-hint"
                    onChange={(e) => {
                      upload(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
                </>
              )}
              {!teamFolder && connectionTrigger}
            </div>
          )}
        </DriveHeader>
      )}
    </>
  );
}
