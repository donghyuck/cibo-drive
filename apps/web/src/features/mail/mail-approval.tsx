import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { useState, useRef, useEffect } from 'react';
import { DocumentIcon } from '../reader/document-art';
import {
  ArrowLeft,
  Folder,
  Mail,
  Paperclip,
  Send,
  Pencil,
  X,
  Check,
} from 'lucide-react';
import { CloseButton } from '../../shared/ui/workspace-buttons';
import { api, post } from '../../shared/api/drive-api';
import { fileSize } from '../team-drive/file-table';

type Item = {
  path?: string[];
  id: string;
  name: string;
  folder: boolean;
  size: number | null;
};
type Sender = { id:string; address:string; provider:string };
type Draft = {
  provider:string;
  id: string;
  state: string;
  nonce: string;
  mode: string;
  expiresAt: string;
  rejected?: string[];
  mail: {
    from: string;
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    text: string;
    inReplyTo?: string;
  };
  edited?: boolean;
  files: { id: string; path: string[]; size: number; revision: number }[];
};
const states: Record<string, string> = {
  accepted:
    '발신 서버가 메일을 접수했습니다. 최종 배달 여부는 메일함에서 확인하세요.',
  partial: '일부 주소만 접수되었습니다. 전체 메일을 다시 보내지 마세요.',
  unknown:
    '발송 결과를 확인할 수 없습니다. 중복 발송을 피하려면 먼저 메일 서버에서 확인하세요.',
  failed:
    '발송하지 못했습니다. 메일 계정과 파일 상태를 확인한 뒤 새 초안을 만들어 주세요.',
  rejected: '발송 요청을 취소했습니다.',
  sending: '발송 처리 중입니다.',
};
const modes: Record<string, string> = {
  new: '새 메일',
  reply: '답장',
  replyAll: '전체 답장',
  forward: '전달',
};
export function MailApprovalLink() {
  const id = new URLSearchParams(location.search).get('mailReview');
  const [closed, close] = useState(false);
  if (!id || !/^[0-9a-f-]{36}$/i.test(id) || closed) return null;
  return (
    <MailDialog
      initialId={id}
      close={() => {
        const url = new URL(location.href);
        url.searchParams.delete('mailReview');
        history.replaceState(history.state, '', url);
        close(true);
      }}
    />
  );
}
function DrivePicker({
  items,
  select,
}: {
  items: Item[];
  select: (items: Item[]) => void;
}) {
  const {t:localizedUi,language}=useUiLocale();
  const senderLabel=(provider:string,address:string)=>
    (provider==='bizbee'?(language==='ko'?'비즈비 메일':'Bizbee Mail'):(language==='ko'?'네이버 메일':'NAVER Mail'))+' · '+address;

  const [query, search] = useState('');
  const [trail, setTrail] = useState<Item[]>([]);
  const [rows, setRows] = useState<Item[]>();
  const [error, fail] = useState('');
  useEffect(() => {
    const c = new AbortController();
    setRows(undefined);
    search('');
    fail('');
    const parent = trail.at(-1);
    api(parent ? 'folder?id=' + parent.id : 'storage-roots', {
      signal: c.signal,
    })
      .then((data) => {
        if (!c.signal.aborted)
          setRows(
            parent
              ? data.entries
              : data.map((r: { id: string; name: string }) => ({
                  ...r,
                  folder: true,
                })),
          );
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, [trail]);
  const visible = rows?.filter((row) =>
    row.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <details className="mail-drive-picker">
      <summary>
        <Paperclip size={15} /><LocalizedUiText id="ui.attach-from-team-drive"/> {items.length}<LocalizedUiText id="ui.10-items"/></summary>
      <SearchInput
        aria-label={localizedUi("ui.search-attachments")}
        placeholder={localizedUi("ui.search-current-folder")}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <small><LocalizedUiText id="ui.up-to-16-mib-total-review"/></small>
      {trail.length > 0 && (
        <button type="button" onClick={() => setTrail(trail.slice(0, -1))}>
          <ArrowLeft size={15} />
          {trail.map((x) => x.name).join(' / ')}
        </button>
      )}
      <div>
        {error ? (
          <p role="alert"><UiMessage text={error}/></p>
        ) : !visible ? (
          localizedUi("ui.loading")
        ) : !visible.length ? (
          query ? (
            localizedUi("ui.no-matching-items-2")
          ) : (
            localizedUi("ui.empty-folder")
          )
        ) : (
          visible.map((row) => {
            const checked = items.some((x) => x.id === row.id);
            return row.folder ? (
              <button
                type="button"
                key={row.id}
                onClick={() => setTrail([...trail, row])}
              >
                <Folder size={15} />
                {row.name}
              </button>
            ) : (
              <label key={row.id}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && items.length >= 10}
                  onChange={() =>
                    select(
                      checked
                        ? items.filter((x) => x.id !== row.id)
                        : [
                            ...items,
                            {
                              ...row,
                              path: [...trail.map((x) => x.name), row.name],
                            },
                          ],
                    )
                  }
                />
                {row.name} · {fileSize(row.size)}
              </label>
            );
          })
        )}
      </div>
    </details>
  );
}
export function MailDialog({
  initialId,
  connection,
  senders,
  initialFiles,
  close,
}: {
  initialFiles?: Item[];
  senders?: Sender[];
  initialId?: string;
  connection?: Sender;
  close: () => void;
}) {
  const {t:localizedUi,language}=useUiLocale();
  const senderLabel=(provider:string,address:string)=>
    (provider==='bizbee'?(language==='ko'?'비즈비 메일':'Bizbee Mail'):(language==='ko'?'네이버 메일':'NAVER Mail'))+' · '+address;

  const dialog = useRef<HTMLDialogElement>(null);
  const [id, setId] = useState(initialId);
  const [draft, set] = useState<Draft>();
  const [busy, wait] = useState(false),
    [error, fail] = useState(''),
    [confirmed, agree] = useState(false);
  const [files, select] = useState<Item[]>(initialFiles ?? []);
  const [editing, edit] = useState(false);
  const [reload, refresh] = useState(0);
  const [uncertain, check] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!id) return;
    const c = new AbortController();
    api('mail-drafts/' + id, { signal: c.signal })
      .then((v) => {
        if (!c.signal.aborted) {
          set(v);
          fail('');
          check(false);
          agree(false);
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, [id, reload]);
  async function prepare(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if ((!connection && !editing) || busy) return;
    const form = new FormData(e.currentTarget);
    const list = (name: string) =>
      String(form.get(name) ?? '')
        .split(/[,;\s]+/)
        .filter(Boolean);
    wait(true);
    fail('');
    try {
      const payload = {
        to: list('to'),
        cc: list('cc'),
        bcc: list('bcc'),
        subject: form.get('subject'),
        body: form.get('body'),
        fileIds: files.map((f) => f.id),
      };
      if (editing && draft) {
        const updated: Draft = await api('mail-drafts/' + draft.id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, nonce: draft.nonce }),
        });
        set(updated);
        edit(false);
        agree(false);
      } else if (connection) {
        const sender=senders && senders.length>1 ? senders.find(s=>s.id===form.get('from')) : connection;
        if(!sender) throw new Error(localizedUi("ui.choose-sending-account"));
        const result = await post('mail-drafts', {
          ...payload,
          mode: 'new',
          connectionId: sender.id, fromProvider:sender.provider, fromAddress:sender.address,
        });
        setId(result.id);
      }
      if (dialog.current) dialog.current.scrollTop = 0;
    } catch (e) {
      if (dialog.current) dialog.current.scrollTop = 0;
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function decide(action: 'send' | 'reject') {
    if (
      !draft ||
      busy ||
      uncertain ||
      draft.state !== 'pending' ||
      (action === 'send' && !confirmed)
    )
      return;
    wait(true);
    fail('');
    try {
      const v = await post('mail-drafts/' + draft.id, {
        nonce: draft.nonce,
        action,
        confirm: confirmed,
      });
      set({ ...draft, ...v });
    } catch (e) {
      check(true);
      fail((e as Error).message + ' 발송 상태를 먼저 확인하세요.');
    } finally {
      wait(false);
    }
  }
  const mail = draft?.mail;
  const showReview = draft?.state === 'pending' && !!mail && !editing;
  function startEdit() {
    if (!draft || busy || uncertain) return;
    select(
      draft.files.map((f) => ({ ...f, name: f.path.at(-1)!, folder: false })),
    );
    agree(false);
    fail('');
    edit(true);
    if (dialog.current) dialog.current.scrollTop = 0;
  }
  function discard() {
    edit(false);
    agree(false);
    fail('');
    if (dialog.current) dialog.current.scrollTop = 0;
  }
  function dismiss() {
    if (busy) return;
    if (
      !editing ||
      window.confirm('저장하지 않은 수정 내용을 버리고 닫을까요?')
    )
      close();
  }

  return (
    <dialog
      className="folder-repository-status outbound-mail"
      ref={dialog}
      aria-labelledby="outbox-title"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
    >
      <header>
        <h2 id="outbox-title">
          <Mail size={19} />
          {editing ? localizedUi("ui.edit-mail-draft") : id ? localizedUi("ui.review-outgoing-mail") : localizedUi("ui.compose-new-mail")}
        </h2>
        {showReview && (
          <button
            type="button"
            className="mail-edit"
            disabled={busy || uncertain}
            onClick={startEdit}
          >
            <Pencil size={15} /><LocalizedUiText id="ui.edit-2"/></button>
        )}
        <CloseButton label={localizedUi("ui.close")} disabled={busy} onClick={dismiss} />
      </header>
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {(editing || (!id && connection)) && (
        <form key={draft?.nonce ?? 'new'} onSubmit={prepare}>
          <fieldset disabled={busy}>
            {!editing && senders && senders.length > 1 ? (
              <label><LocalizedUiText id="ui.from"/><Dropdown name="from" required defaultValue="">
                  <option value="" disabled><LocalizedUiText id="ui.choose-sending-account"/></option>
                  {senders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {senderLabel(s.provider,s.address)}
                    </option>
                  ))}
                </Dropdown>
              </label>
            ) : (
              <strong><LocalizedUiText id="ui.from-2"/> {mail && draft ? senderLabel(draft.provider,mail.from) : connection && senderLabel(connection.provider,connection.address)}</strong>
            )}
            {(['to', 'cc', 'bcc'] as const).map((name, i) => (
              <label key={name}>
                {[localizedUi("ui.to"), localizedUi("ui.cc"), localizedUi("ui.bcc")][i]}
                <input
                  name={name}
                  required={!i}
                  defaultValue={mail?.[name].join(', ')}
                  autoComplete="off"
                  placeholder={localizedUi("ui.separate-email-addresses-with-commas")}
                />
              </label>
            ))}
            <label><LocalizedUiText id="ui.title"/><input
                required
                name="subject"
                defaultValue={mail?.subject}
                maxLength={500}
              />
            </label>
            <label><LocalizedUiText id="ui.body"/><textarea
                required
                name="body"
                rows={6}
                defaultValue={mail?.text}
                maxLength={editing ? 48000 : 8000}
              />
            </label>
            <DrivePicker items={files} select={select} />
            {files.map((f) => (
              <div className="mail-file" key={f.id}>
                <DocumentIcon name={f.name} />
                <span>
                  {f.name}
                  <small>
                    {f.path?.slice(0, -1).join(' / ')} · {fileSize(f.size)}
                  </small>
                </span>
                <button
                  type="button"
                  aria-label={f.name + localizedUi("ui.remove-attachment-2")}
                  title={localizedUi("ui.remove-attachment")}
                  onClick={() => select(files.filter((x) => x.id !== f.id))}
                >
                  <X size={16} />
                </button>
              </div>
            ))}
          </fieldset>
          <footer>
            <button
              type="button"
              disabled={busy}
              onClick={editing ? discard : close}
            >
              {editing ? localizedUi("ui.cancel-edits") : localizedUi("ui.close")}
            </button>
            <button className="primary" disabled={busy}>
              {busy ? localizedUi("ui.saving") : editing ? localizedUi("ui.save-and-review") : localizedUi("ui.review-before-sending")}
            </button>
          </footer>
        </form>
      )}
      {id && !draft && !error && <p role="status"><LocalizedUiText id="ui.checking-draft"/></p>}
      {showReview && draft && mail && (
        <>
          <div className="mail-review-scroll">
            <small>
              {draft.edited && (
                <span className="mail-saved">
                  <Check size={14} /><LocalizedUiText id="ui.edited"/></span>
              )}{' '}
              {modes[draft.mode]} <LocalizedUiText id="ui.approval-expired"/>{' '}
              {new Date(draft.expiresAt).toLocaleString(language)}
            </small>
            <dl>
              {[
                [localizedUi("ui.from"), senderLabel(draft!.provider,mail.from)],
                [localizedUi("ui.to"), mail.to.join(', ')],
                [localizedUi("ui.cc"), mail.cc.join(', ')],
                [localizedUi("ui.bcc"), mail.bcc.join(', ')],
                [localizedUi("ui.title"), mail.subject],
              ].map(([label, value]) =>
                value ? (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ) : null,
              )}
            </dl>
            <pre>{mail.text}</pre>
            <strong><LocalizedUiText id="ui.attachments"/> {draft.files.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></strong>
            {draft.files.length > 0 && (
              <small><LocalizedUiText id="ui.approving-sends-the-original-files-at"/></small>
            )}
            {draft.files.map((f) => (
              <div className="mail-file" key={f.id}>
                <DocumentIcon name={f.path.at(-1)!} />
                <span>
                  {f.path.at(-1)}
                  <small>
                    {f.path.slice(0, -1).join(' / ')} · {fileSize(f.size)} <LocalizedUiText id="ui.version"/> {f.revision}
                  </small>
                </span>
              </div>
            ))}
            {draft.mode === 'forward' && (
              <small><LocalizedUiText id="ui.original-attachments-from-the-forwarded-message"/></small>
            )}
          </div>
          <label className="mail-confirm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy || uncertain}
              onChange={(e) => agree(e.target.checked)}
            /><LocalizedUiText id="ui.i-have-reviewed-the-recipients-message"/></label>
          <footer>
            <button
              disabled={busy || uncertain}
              onClick={() => void decide('reject')}
            ><LocalizedUiText id="ui.cancel-request"/></button>
            <button
              className="primary"
              disabled={!confirmed || busy || uncertain}
              onClick={() => void decide('send')}
            >
              <Send size={15} />
              {busy ? localizedUi("ui.processing-2") : localizedUi("ui.approve-and-send")}
            </button>
          </footer>
        </>
      )}
      {draft && draft.state !== 'pending' && (
        <p role="status">
          {states[draft.state]}{' '}
          {draft.rejected?.length
            ? localizedUi("ui.rejected-addresses") + draft.rejected.join(', ')
            : ''}
        </p>
      )}
      {(uncertain || draft?.state === 'sending') && (
        <button disabled={busy} onClick={() => refresh((n) => n + 1)}><LocalizedUiText id="ui.check-send-status"/></button>
      )}
    </dialog>
  );
}
