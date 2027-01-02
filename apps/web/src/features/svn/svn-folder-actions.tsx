import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { api } from '../../shared/api/drive-api';
import { RepositoryPicker } from '../team-drive/empty-team-folder';
import type { SyncSettings } from './svn-directory-picker';
import { CloseButton } from '../../shared/ui/workspace-buttons';

export function SvnFolderActions({
  id,
  updated,
}: {
  id: string;
  updated: () => void;
}) {
  const { label } = useDriveLocale();
  const [open, setOpen] = useState(false),
    [ready, setReady] = useState<SyncSettings>();
  const [error, setError] = useState(''),
    dialog = useRef<HTMLDialogElement>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    const panel = dialog.current!;
    panel.showModal();
    const controller = new AbortController();
    setError('');
    setReady(undefined);
    api('personal-svn/folders/' + id + '/settings', {
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.settings) setReady(data.settings);
        else setError(label('연결이 해제되었습니다.', 'Connection removed.'));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => {
      controller.abort();
      panel.close();
    };
  }, [id, open, retry]);
  const title = label('SVN 연결 설정', 'SVN settings');
  return (
    <div className="svn-folder-actions">
      <button type="button" onClick={() => setOpen(true)}>
        <Settings2 size={15} />
        {label('설정 편집', 'Edit settings')}
      </button>
      {open && (
        <dialog
          ref={dialog}
          className="folder-repository-status svn-sync-dialog"
          aria-label={title}
          onCancel={() => setOpen(false)}
        >
          <header>
            <h2>{title}</h2>
            <CloseButton
              autoFocus
              label={label('닫기', 'Close')}
              onClick={() => setOpen(false)}
            />
          </header>
          {error ? (
            <>
              <p role="alert"><UiMessage text={error}/></p>
              <button onClick={() => setRetry((n) => n + 1)}>
                {label('다시 확인', 'Check again')}
              </button>
            </>
          ) : ready ? (
            <RepositoryPicker
              folderId={id}
              saved={ready}
              onSave={() => {
                setOpen(false);
                updated();
              }}
            />
          ) : (
            <p role="status">{label('불러오는 중…', 'Loading…')}</p>
          )}
        </dialog>
      )}
    </div>
  );
}
