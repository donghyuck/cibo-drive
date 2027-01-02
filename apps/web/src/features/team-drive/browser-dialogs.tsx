import { UiMessage, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import { TeamDocumentDetails } from './team-document-details';
import { CloseButton } from '../../shared/ui/workspace-buttons';
import { ListFileInformation } from './file-information';
import { Upload } from 'lucide-react';
import { FileActions } from './file-actions';
import { TeamShareDialog } from './team-share-dialog';
import { EntryTools } from './entry-tools';
import { MoveConfirmation } from './move-confirmation';
import { FilePreview } from './file-preview';
import { post, filePreviewUrl } from '../../shared/api/drive-api';

import type { BrowserState } from './use-browser-state';

export function BrowserDialogs({ state }: { state: BrowserState }) {
  const {
    navigation: {
      active,
      mode,
      current,
      setRevision,
      setFolder,
      teamView,
      teamWritable,
      writable,
      updateAllowed,
      allowItem,
      trail,
      setTrail,
      read,
      navigate,
    },
    display: { label, accountId, canClassify, notify, busy, error, setError, perform },
    filters: { setFilter, setQuery },
    listing: { visible },
    actions: { setName, name, dialog, dragging, uploadHint },
    detailsPane: {
      details,
      setDetails,
      detailsTab,
      setDetailsTab,
      inspect,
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
    },
  } = state;
  return (
    <>
      {move && (
        <MoveConfirmation
          move={move}
          cancel={() => setMove(null)}
          moved={() => {
            setMove(null);
            void perform(async () => {
              setFolder(await read(current.id));
              setRevision((n) => n + 1);
              notify({ tone: 'success', message: move.item.name + ' 항목을 이동했습니다.' });
            });
          }}
        />
      )}
      {teamView && writable && sharing && <TeamShareDialog key={sharing.id} file={sharing} close={() => setSharing(null)} />}
      {context && (
        <FileActions
          share={teamView && allowItem(context.item, 'update') ? () => setSharing(context.item) : undefined}
          copyLink={
            teamView
              ? () => {
                  void navigator.clipboard
                    .writeText(new URL(filePreviewUrl(context.item.id), location.origin).href)
                    .then(() => notify({ message: '링크를 복사했습니다.' }))
                    .catch(() => setError('링크를 복사할 수 없습니다.'));
                }
              : undefined
          }
          details={teamView ? () => inspect(context.item) : undefined}
          item={context.item}
          point={context.point}
          writable={teamWritable}
          updateAllowed={allowItem(context.item, 'update')}
          createAllowed={allowItem(context.item, 'create')}
          deleteAllowed={allowItem(context.item, 'delete')}
          close={() => setContext(null)}
          choose={(action) => {
            const { item } = context;
            setContext(null);
            if (action === 'question') {
              showQuestion(item.id, true);
              return;
            }
            if (action === 'open') {
              if (item.folder) void navigate(item.id, item);
              else openPreview(item);
              return;
            }
            setInitialAction(action);
            if (action === 'move') setMoveFrom(item.parent_id ?? current.id);
            setManaged(item);
          }}
        />
      )}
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
          changed={(action) => {
            const messages = {
              disconnect: 'SVN 연결을 해제했습니다. 폴더와 파일은 유지됩니다.',
              rename: '이름을 변경했습니다.',
              move: '이동했습니다.',
              trash: '휴지통으로 옮겼습니다.',
              restore: '복원했습니다.',
            };
            notify({ message: messages[action] });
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
      {fileInformation && active && visible.some((item) => item.id === fileInformation.file.id) && (
        <ListFileInformation
          key={fileInformation.file.id}
          file={fileInformation.file}
          anchor={fileInformation.anchor}
          close={() => setFileInformation((currentInfo) => (currentInfo?.anchor === fileInformation.anchor ? null : currentInfo))}
        />
      )}
      {preview && active && (
        <FilePreview
          key={preview.id}
          file={preview}
          accountId={accountId}
          detailsPane={
            teamView
              ? {
                  open: details,
                  toggle: setDetails,
                  content: visible.some((f) => f.id === preview.id) ? (
                    <TeamDocumentDetails
                      tab={detailsTab}
                      setTab={setDetailsTab}
                      noteCount={noteCount}
                      onNotesChanged={updateNoteCount}
                      accountId={accountId}
                      writable={writable}
                      admin={canClassify}
                      panelId="preview-document-details"
                      selected={visible.filter((f) => f.id === preview.id)}
                      location={trail.map((p) => p.name).join(' / ')}
                      close={() => setDetails(false)}
                    />
                  ) : undefined,
                }
              : { open: previewDetails, toggle: setPreviewDetails }
          }
          returnToSearch={mode === 'evidence'}
          source={preview.source}
          writable={updateAllowed}
          canClassify={canClassify && updateAllowed}
          onClassified={() => {
            setRevision((n) => n + 1);
            void read(current.id)
              .then(setFolder)
              .catch((e) => setError(e.message));
          }}
          onRestored={(version) => {
            closePreview();
            setRevision((n) => n + 1);
            notify({ message: `v${version}으로 복원했습니다.` });
            void read(current.id)
              .then(setFolder)
              .catch((e) => setError(e.message));
          }}
          close={closePreview}
        />
      )}
      {dragging && (
        <div className="drop">
          <Upload />
          <strong>
            <LocalizedUiText id="ui.upload-files-to-this-folder" />
          </strong>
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
                setRevision((n) => n + 1);
                setFilter('전체');
                setQuery('');
                notify({ message: '폴더를 만들었습니다.' });
              });
            }}
          >
            <header>
              <h2 id="folder-title">{label('새 폴더', 'New folder')}</h2>
              <CloseButton className="icon" label={label('닫기', 'Close')} onClick={() => dialog.current?.close()} />
            </header>
            <label>
              <LocalizedUiText id="ui.folder-name" />
              <input autoFocus required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {error && (
              <p role="alert">
                <UiMessage text={error} />
              </p>
            )}
            <footer>
              <button type="button" onClick={() => dialog.current?.close()}>
                <LocalizedUiText id="ui.cancel" />
              </button>
              <button className="primary" disabled={busy || !name.trim()}>
                <LocalizedUiText id="ui.create" />
              </button>
            </footer>
          </form>
        </dialog>
      )}
    </>
  );
}
