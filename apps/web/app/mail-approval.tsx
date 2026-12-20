import { useState, useRef, useEffect } from 'react';
import { DocumentIcon } from './document-art';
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
import { CloseButton } from './workspace-buttons';
import { api, post } from './drive-api';
import { fileSize } from './file-table';

type Item = {
  path?: string[];
  id: string;
  name: string;
  folder: boolean;
  size: number | null;
};
type Draft = {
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
        <Paperclip size={15} />팀 드라이브에서 첨부 · {items.length}/10개
      </summary>
      <input
        type="search"
        aria-label="첨부파일 검색"
        placeholder="현재 폴더에서 검색"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <small>
        합계 16 MiB까지 · 검토 화면에서 파일 경로와 버전을 확인하세요.
      </small>
      {trail.length > 0 && (
        <button type="button" onClick={() => setTrail(trail.slice(0, -1))}>
          <ArrowLeft size={15} />
          {trail.map((x) => x.name).join(' / ')}
        </button>
      )}
      <div>
        {error ? (
          <p role="alert">{error}</p>
        ) : !visible ? (
          '불러오는 중…'
        ) : !visible.length ? (
          query ? (
            '일치하는 항목이 없습니다.'
          ) : (
            '비어 있는 폴더입니다.'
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
  senders?: { id: string; address: string }[];
  initialId?: string;
  connection?: { id: string; address: string };
  close: () => void;
}) {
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
        const result = await post('mail-drafts', {
          ...payload,
          mode: 'new',
          connectionId: form.get('from') ?? connection.id,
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
          {editing ? '메일 초안 수정' : id ? '메일 발송 검토' : '새 메일 작성'}
        </h2>
        {showReview && (
          <button
            type="button"
            className="mail-edit"
            disabled={busy || uncertain}
            onClick={startEdit}
          >
            <Pencil size={15} />
            수정하기
          </button>
        )}
        <CloseButton label="닫기" disabled={busy} onClick={dismiss} />
      </header>
      {error && <p role="alert">{error}</p>}
      {(editing || (!id && connection)) && (
        <form key={draft?.nonce ?? 'new'} onSubmit={prepare}>
          <fieldset disabled={busy}>
            {!editing && senders && senders.length > 1 ? (
              <label>
                보내는 사람
                <select name="from" required defaultValue="">
                  <option value="" disabled>
                    발신 계정 선택
                  </option>
                  {senders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.address}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <strong>보내는 사람 · {mail?.from ?? connection?.address}</strong>
            )}
            {(['to', 'cc', 'bcc'] as const).map((name, i) => (
              <label key={name}>
                {['받는 사람', '참조', '숨은 참조'][i]}
                <input
                  name={name}
                  required={!i}
                  defaultValue={mail?.[name].join(', ')}
                  autoComplete="off"
                  placeholder="이메일 주소를 쉼표로 구분하세요."
                />
              </label>
            ))}
            <label>
              제목
              <input
                required
                name="subject"
                defaultValue={mail?.subject}
                maxLength={500}
              />
            </label>
            <label>
              본문
              <textarea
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
                  aria-label={f.name + ' 첨부 해제'}
                  title="첨부 해제"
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
              {editing ? '수정 취소' : '닫기'}
            </button>
            <button className="primary" disabled={busy}>
              {busy ? '저장 중…' : editing ? '저장 후 검토' : '발송 전 확인'}
            </button>
          </footer>
        </form>
      )}
      {id && !draft && !error && <p role="status">초안을 확인하고 있습니다.</p>}
      {showReview && draft && mail && (
        <>
          <div className="mail-review-scroll">
            <small>
              {draft.edited && (
                <span className="mail-saved">
                  <Check size={14} />
                  수정됨
                </span>
              )}{' '}
              {modes[draft.mode]} · 승인 만료{' '}
              {new Date(draft.expiresAt).toLocaleString('ko-KR')}
            </small>
            <dl>
              {[
                ['보내는 사람', mail.from],
                ['받는 사람', mail.to.join(', ')],
                ['참조', mail.cc.join(', ')],
                ['숨은 참조', mail.bcc.join(', ')],
                ['제목', mail.subject],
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
            <strong>첨부파일 {draft.files.length}개</strong>
            {draft.files.length > 0 && (
              <small>
                승인하면 아래 버전의 원본 파일을 모든 수신자에게 보냅니다.
                파일이 변경되면 발송이 중단됩니다.
              </small>
            )}
            {draft.files.map((f) => (
              <div className="mail-file" key={f.id}>
                <DocumentIcon name={f.path.at(-1)!} />
                <span>
                  {f.path.at(-1)}
                  <small>
                    {f.path.slice(0, -1).join(' / ')} · {fileSize(f.size)} ·
                    버전 {f.revision}
                  </small>
                </span>
              </div>
            ))}
            {draft.mode === 'forward' && (
              <small>전달하는 메일의 원래 첨부파일은 포함되지 않습니다.</small>
            )}
          </div>
          <label className="mail-confirm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy || uncertain}
              onChange={(e) => agree(e.target.checked)}
            />
            수신자와 본문, 첨부파일을 확인했습니다.
          </label>
          <footer>
            <button
              disabled={busy || uncertain}
              onClick={() => void decide('reject')}
            >
              요청 취소
            </button>
            <button
              className="primary"
              disabled={!confirmed || busy || uncertain}
              onClick={() => void decide('send')}
            >
              <Send size={15} />
              {busy ? '처리 중…' : '승인하고 발송'}
            </button>
          </footer>
        </>
      )}
      {draft && draft.state !== 'pending' && (
        <p role="status">
          {states[draft.state]}{' '}
          {draft.rejected?.length
            ? '거절된 주소 · ' + draft.rejected.join(', ')
            : ''}
        </p>
      )}
      {(uncertain || draft?.state === 'sending') && (
        <button disabled={busy} onClick={() => refresh((n) => n + 1)}>
          발송 상태 확인
        </button>
      )}
    </dialog>
  );
}
