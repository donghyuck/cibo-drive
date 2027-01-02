import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { useState, useEffect, useRef } from 'react';
import { X, GitCommitHorizontal } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';

type Proposal = {
  state: string;
  author: string;
  directory: string;
  folder: string;
  revision: number;
  message: string;
  expiresAt: string;
  entries: { path: string; action: 'add' | 'modify'; folder: boolean }[];
  job?: {
    phase: string;
    done: number;
    total: number;
    error?: string;
    revision?: number;
    skipped: number;
  };
};
export function GoogleApprovalLink() {
  const [id, setId] = useState('');
  useEffect(() => {
    const read = () => {
      const key = new URLSearchParams(location.search).get('svnReview');
      setId(key && /^[a-f0-9-]{36}$/i.test(key) ? key : '');
    };
    read();
    window.addEventListener('popstate', read);
    return () => window.removeEventListener('popstate', read);
  }, []);
  return id ? (
    <Approval
      key={id}
      id={id}
      close={() => {
        const u = new URL(location.href);
        u.searchParams.delete('svnReview');
        history.replaceState(history.state, '', u);
        setId('');
      }}
    />
  ) : null;
}
function Approval({ id, close }: { id: string; close: () => void }) {
  const {t:localizedUi,language}=useUiLocale();

  const ref = useRef<HTMLDialogElement>(null);
  const [request, set] = useState<Proposal>();
  const [failure, fail] = useState('');
  const [busy, wait] = useState(false);
  const [tick, refresh] = useState(0);
  const path = 'personal-drives/google-commit-requests/' + id;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let stop = false,
      timer: number;
    const read = async () => {
      try {
        const data: Proposal = await api(path);
        if (stop) return;
        set(data);
        fail('');
        if (['running', 'starting'].includes(data.state))
          timer = window.setTimeout(read, 2200);
      } catch (e) {
        if (!stop) fail((e as Error).message);
      }
    };
    void read();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [path, tick]);
  async function decide(action: 'approve' | 'reject') {
    if (busy || request?.state !== 'awaiting_approval') return;
    wait(true);
    try {
      const result = await post(path, { action });
      set({ ...request, ...result });
      refresh((n) => n + 1);
    } catch (e) {
      fail((e as Error).message + ' 이력을 확인한 뒤 다시 조회하세요.');
    } finally {
      wait(false);
    }
  }
  const job = request?.job;
  return (
    <div className="workspace">
      <dialog
        className="svn-unified agent-svn-request"
        ref={ref}
        aria-labelledby="agent-svn-title"
        onCancel={close}
      >
        <header>
          <div>
            <h2 id="agent-svn-title"><LocalizedUiText id="ui.approve-svn-commit"/></h2>
            <p><LocalizedUiText id="ui.agent-requested-task"/></p>
          </div>
          <button className="svn-x" aria-label={localizedUi("ui.close")} onClick={close}>
            <X size={16} />
          </button>
        </header>
        {failure ? (
          <p role="alert">{failure}</p>
        ) : !request ? (
          <p role="status"><LocalizedUiText id="ui.checking-request"/></p>
        ) : (
          <>
            <strong>{request.folder}</strong>
            <p className="svn-hint">
              {request.directory} · {request.author} · r{request.revision} <LocalizedUiText id="ui.base"/></p>
            <section aria-label={localizedUi("ui.commit-target")}>
              {request.entries.map((e) => (
                <div key={e.path}>
                  <b>{e.action === 'add' ? localizedUi("ui.add") : localizedUi("ui.edit")}</b>
                  <span>
                    {e.path}
                    {e.folder ? '/' : ''}
                  </span>
                </div>
              ))}
            </section>
            <strong><LocalizedUiText id="ui.commit-message"/></strong>
            <p className="agent-svn-message">{request.message}</p>
            {request.state === 'awaiting_approval' ? (
              <p className="svn-hint">
                {new Date(request.expiresAt).toLocaleTimeString(language)}<LocalizedUiText id="ui.can-be-approved-changed-items-will"/></p>
            ) : (
              <p role="status">
                {request.state === 'rejected'
                  ? localizedUi("ui.approval-request-rejected")
                  : (job?.error ??
                    (job?.revision
                      ? 'SVN r' +
                        job.revision +
                        localizedUi("ui.completed-deferred") +
                        job.skipped +
                        localizedUi("ui.items-2")
                      : (job?.phase ?? localizedUi("ui.processing")) +
                        ' ' +
                        (job?.done ?? 0) +
                        ' / ' +
                        request.entries.length))}
              </p>
            )}
          </>
        )}
        <footer>
          {failure ? (
            <button onClick={() => refresh((n) => n + 1)}><LocalizedUiText id="ui.check-status-again"/></button>
          ) : request?.state === 'awaiting_approval' ? (
            <>
              <button disabled={busy} onClick={() => decide('reject')}><LocalizedUiText id="ui.reject"/></button>
              <button
                disabled={busy}
                className="svn-primary"
                onClick={() => decide('approve')}
              >
                <GitCommitHorizontal size={16} /> {request.entries.length}<LocalizedUiText id="ui.items-and-commit" englishLeadingSpace/></button>
            </>
          ) : (
            <button onClick={close}><LocalizedUiText id="ui.close"/></button>
          )}
        </footer>
      </dialog>
    </div>
  );
}
