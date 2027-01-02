import { DriveLabelScope } from './drive-labels';
import { SvnScope } from '../svn/svn-commit';
import { TrashPage } from './trash-page';
import { EvidenceSearch } from '../search/evidence-search';

import { designPreview } from '../../shared/preferences';
import { BrowserHeader } from './browser-header';
import { BrowserControls } from './browser-controls';
import { BrowserResults } from './browser-results';
import { BrowserDialogs } from './browser-dialogs';
import { useBrowserState } from './use-browser-state';
export type { Folder, FolderPath, FolderSvnSummary } from '../../folder';

export function FileBrowser(props: Parameters<typeof useBrowserState>[0]) {
  const state = useBrowserState(props);
  const {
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
  } = state;
  return (
    <section
      className="workspace"
      data-team-documents={teamView || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (mode === 'files' && !recent && writable && !busy) setDragging(true);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (mode === 'files' && !recent) upload(Array.from(e.dataTransfer.files));
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDragging(false);
      }}
    >
      <DriveLabelScope
        enabled={active && teamFolder && !folderLoading && !recent && !designPreview && !searchQuery}
        current={current}
        revision={revision}
        items={folder.entries}
      >
        <div className="workspace-flow" inert={!!preview && active}>
          <div hidden={mode !== 'evidence'}>
            <EvidenceSearch
              key={previewScope}
              previewScope={previewScope}
              roots={roots}
              active={active && mode === 'evidence'}
              initialDocumentType={catalogFilter}
              initialProject={currentProject}
              open={(hit) => openPreview({ id: hit.fileId, name: hit.name, source: hit })}
            />
          </div>
          <SvnScope
            scope={svnScope}
            revision={revision}
            updated={() => {
              setRevision((n) => n + 1);
              void read(current.id)
                .then((next) => setFolder((old) => (old.current.id === current.id ? next : old)))
                .catch((e) => setError(e.message));
            }}
          >
            <div hidden={mode !== 'files' && !keywordView}>
              <div className="content">
                <BrowserHeader state={state} />
                <BrowserControls state={state} />
                <BrowserResults state={state} />
              </div>
            </div>
          </SvnScope>
        </div>
        {mode === 'trash' && active && (
          <TrashPage
            canPurge={canPurge}
            writable={teamWritable}
            refreshKey={revision}
            restore={setManaged}
            onPurged={() => notify({ message: '휴지통에서 삭제했습니다. 원본과 버전의 저장소 정리를 요청했습니다.' })}
            onBack={() => {
              onMode('files');
              requestAnimationFrame(() => folderHeading.current?.focus());
            }}
          />
        )}
        <BrowserDialogs state={state} />
      </DriveLabelScope>
    </section>
  );
}
