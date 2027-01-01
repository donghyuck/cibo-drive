import { core } from './rust-core.js';
import express from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { createTransport } from 'nodemailer';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { HttpError } from './drive-db.js';
import type { Settings } from './drive.js';
import { aiTree, tree } from './drive-reads.js';
import { storageFor } from './object-storage.js';
import { openSecret } from '../../../scripts/recovery/storage.mjs';
import { mailRead, mailContext, personalMail } from './personal-mail.js';

const address = z.email().max(254);
const recipients = z.array(address).max(30);
const title = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const draftInput = z
  .object({
    connectionId: z.uuid(),
    replacesExpiredId: z.uuid().optional(),
    fromAddress: z.email().max(254).optional(),
    fromProvider: z.enum(['naver','bizbee']).optional(),
    mode: z.enum(['new', 'reply', 'replyAll', 'forward']),
    source: mailRead.omit({ connectionId: true }).strict().optional(),
    to: recipients.default([]),
    cc: recipients.default([]),
    bcc: recipients.default([]),
    subject: title.optional(),
    body: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .regex(/^[^\0]+$/),
    fileIds: z.array(z.uuid()).max(10).default([]),
  })
  .strict();
const editInput = z
  .object({
    nonce: z.uuid(),
    to: recipients.min(1),
    cc: recipients,
    bcc: recipients,
    subject: title,
    body: z
      .string()
      .trim()
      .min(1)
      .max(48000)
      .regex(/^[^\0]+$/),
    fileIds: z.array(z.uuid()).max(10),
  })
  .strict();
type Actor = { id: string; space_id: number | null; token?: string; grantId?: string };
function sameGrant(a: Actor, b: Actor) {
  if (core) return !!core.grant(Number(!!(a.grantId && b.grantId)),Number(a.grantId===b.grantId),Number(a.token===b.token));
  return a.grantId && b.grantId ? a.grantId === b.grantId : a.token === b.token;
}
type FileRef = {
  id: string;
  name: string;
  path: string[];
  size: number;
  revision: number;
  hash: string | null;
  key: string;
  storage: number;
};
type Mail = {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
};
type Draft = {
  id: string;
  nonce: string;
  owner: Actor;
  connection: string;
  provider: 'naver'|'bizbee';
  version: string;
  attachmentVersion?: string;
  chatApproval: boolean;
  edited?: boolean;
  expires: number;
  mode: string;
  mail: Mail;
  files: FileRef[];
  state:
    | 'pending'
    | 'sending'
    | 'accepted'
    | 'partial'
    | 'unknown'
    | 'rejected'
    | 'failed';
  rejected?: string[];
};
const validMinutes = 30;
const validity = validMinutes * 60_000;
const kst = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium',
});
function deadline(expires: number) {
  return {
    expiresAt: new Date(expires).toISOString(),
    expiresAtKst: kst.format(expires) + ' KST',
    validMinutes,
  };
}
type Receipt = Pick<Draft, 'owner'|'connection'|'expires'|'state'|'edited'> & {
  teamFiles: boolean;
  fingerprint: string;
  replacementId?: string;
};
function fingerprint(d: Draft) {
  return createHash('sha256').update(JSON.stringify([
    d.connection, d.provider, d.mode, d.mail, d.files,
  ])).digest('hex');
}
type ReceiptState = Pick<Receipt, 'expires'|'state'|'edited'|'replacementId'>;
function receiptStatus(id: string, r: ReceiptState) {
  const expired = r.state === 'pending';
  return {
    id, ...deadline(r.expires), state: expired ? 'expired' : r.state,
    canReplace: expired && !r.edited && !r.replacementId,
    replacementId: r.replacementId,
    reason: r.replacementId ? '이미 새 초안이 있습니다. 새 초안의 상태를 확인하세요.'
      : expired ? '30분 안에 승인이 완료되지 않아 발송 전에 만료되었습니다.'
      : '발송 처리 기록이 있습니다. 다시 발송하지 마세요.',
  };
}
export class MailStatusError extends HttpError {
  constructor(readonly detail: Record<string,unknown>, message: string) {
    super(detail.code === 'MAIL_STATUS_UNAVAILABLE' ? 404 : 410, message);
  }
}
const maxBytes = 16 * 1024 * 1024;
const unavailable = () =>
  new MailStatusError({code:'MAIL_STATUS_UNAVAILABLE',canReplace:false}, '현재 연결에서 발송 기록을 확인할 수 없습니다. 발송 여부를 확인하기 전에는 새 초안을 만들거나 재발송하지 마세요.');
const changed = () =>
  new HttpError(
    409,
    '연결 또는 첨부파일이 변경되었습니다. 새 초안을 만들어 주세요.',
  );
const invalid = () =>
  new HttpError(400, '메일 주소, 제목, 본문과 원본 메일을 확인하세요.');
const boxes = new WeakMap<Settings, ReturnType<typeof makeOutbox>>();
export function outbox(settings: Settings) {
  let box = boxes.get(settings);
  if (!box) {
    box = makeOutbox(settings);
    boxes.set(settings, box);
  }
  return box;
}
export function smtpEndpoint(provider: string, env: NodeJS.ProcessEnv) {
  const host =
    provider === 'naver' ? 'smtp.naver.com' : env.CIBO_BIZBEE_SMTP_HOST?.trim();
  const port =
    provider === 'naver' ? 587 : Number(env.CIBO_BIZBEE_SMTP_PORT || 587);
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || ![465, 587].includes(port))
    return;
  return { host, port, secure: port === 465, requireTLS: true };
}
export type Delivery = {
  mail: Mail;
  attachments: { filename: string; content: Buffer }[];
  messageId: string;
  disableFileAccess: true;
  disableUrlAccess: true;
};
export type Transport = (
  config: NonNullable<ReturnType<typeof smtpEndpoint>> & {
    auth: { user: string; pass: string };
  },
  payload: Delivery,
) => Promise<{ accepted: string[]; rejected: string[] }>;
// Keep Bcc addresses only in the delivery envelope, never in MIME headers.
export function mailHeaders(mail: Mail) {
  const { bcc, ...visible } = mail;
  return {
    ...visible,
    envelope: { from: mail.from, to: [...mail.to, ...mail.cc, ...bcc] },
  };
}
export const deliver: Transport = async (
  config,
  { mail, attachments, messageId },
) => {
  const client = createTransport({
    ...config,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 60000,
    disableFileAccess: true,
    disableUrlAccess: true,
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
  });
  try {
    const result = await client.sendMail({
      ...mailHeaders(mail),
      attachments,
      messageId,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return {
      accepted: result.accepted.map(String),
      rejected: result.rejected.map(String),
    };
  } finally {
    client.close();
  }
};
function makeOutbox(settings: Settings) {
  const { db, serverEnv: env = process.env } = settings;
  const drafts = new Map<string, Draft>();
  const receipts = new Map<string, Receipt>();
  const inbox = personalMail(settings);
  let sending = false;
  function expire() {
    const now = Date.now();
    for (const [id, r] of receipts)
      if (r.expires + validity <= now) receipts.delete(id);
    for (const [id, d] of drafts) {
      if (d.expires > now || d.state === 'sending') continue;
      drafts.delete(id);
      if (d.expires + validity > now) {
        receipts.set(id, {
          owner: d.owner, connection: d.connection, expires: d.expires,
          state: d.state, edited: d.edited, teamFiles: !!d.files.length,
          fingerprint: fingerprint(d),
        });
      }
    }
  }
  function receipt(actor: Actor, id: string) {
    const r = receipts.get(id);
    if (!r || actor.id !== r.owner.id || (actor.token && !sameGrant(actor,r.owner))
        || (r.teamFiles && actor.space_id !== r.owner.space_id)) return;
    return r;
  }
  function closed(id: string, r: ReceiptState) {
    const status = receiptStatus(id,r);
    return new MailStatusError({
      ...status, code: status.state === 'expired' ? 'MAIL_DRAFT_EXPIRED' : 'MAIL_DRAFT_CLOSED',
    }, status.expiresAtKst + ' · ' + status.reason);
  }
  function ensureTime(d: Draft) {
    if (d.expires > Date.now()) return;
    throw closed(d.id, {expires:d.expires, edited:d.edited, state:'pending'});
  }
  function scheduleCleanup() {
    for (const delay of [validity, 2 * validity])
      setTimeout(expire, delay + 100).unref();
  }
  async function account(actor: Actor, id: string, files: boolean) {
    if (files && actor.space_id === null) throw unavailable();
    // Team files require current membership. An explicitly approved Bizbee
    // account belongs to its owner and survives workspace changes.
    const {rows:[row]} = await db.query(
      `SELECT p.*, EXISTS (
         SELECT 1 FROM personal_mail_connection other
         WHERE other.account_id=p.account_id AND other.provider=p.provider
           AND other.id<>p.id AND other.mcp_enabled
       ) AS multiple FROM personal_mail_connection p
       JOIN user_acnt a ON a.acnt_idntfr=p.account_id
       WHERE p.id=$1 AND p.account_id=$2 AND a.acnt_stts_cd='active'
         AND p.mcp_enabled AND p.send_enabled
         AND (
           (NOT $4 AND (($5::text IS NULL AND p.provider='bizbee') OR EXISTS (
              SELECT 1 FROM mcp_acs_tkn t WHERE t.tkn_sha256=$5 AND t.acnt_idntfr=a.acnt_idntfr
                AND (p.provider='bizbee' OR (p.provider='naver' AND t.personal_naver_yn AND t.doc_space_idntfr IS NULL))
                AND t.personal_mail_yn AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))
           OR (EXISTS (SELECT 1 FROM doc_space_acs_authrt m WHERE m.acnt_idntfr=a.acnt_idntfr
                       AND m.doc_space_idntfr=$3)
               AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM mcp_acs_tkn t
                 WHERE t.tkn_sha256=$5 AND t.acnt_idntfr=a.acnt_idntfr AND t.doc_space_idntfr=$3
                 AND t.expry_dt>now() AND t.pkce_challenge IS NULL)))
         )`, [id,actor.id,actor.space_id,files,actor.token??null]);
    if (!row)
      throw new HttpError(403, '메일 연결 설정에서 승인 후 발송을 허용하세요.');
    if (actor.token && files && !row.drive_attachment_enabled)
      throw new HttpError(
        403,
        '메일 연결 설정에서 AI Agent 팀 파일 첨부 요청을 허용하세요. 원본 읽기 권한은 필요하지 않습니다.',
      );
    if (!smtpEndpoint(row.provider, env))
      throw new HttpError(503, '비즈비 발신 서버 설정이 필요합니다.');
    return row;
  }
  async function chatAllowed(actor: Actor, tokenId: string | null) {
    if (!actor.token || !tokenId) return false;
    const { rowCount } = await db.query(
      `SELECT 1 FROM mcp_acs_tkn WHERE tkn_sha256=$1 AND acnt_idntfr=$2
       AND (doc_space_idntfr=$3 OR personal_mail_yn) AND oauth_clnt_id IN ('cibo-chatgpt','cibo-codex')
       AND (service_scopes IS NULL OR 'mail:send'=ANY(service_scopes)) AND oauth_rsrc_url=$4 AND tkn_idntfr=$5 AND expry_dt>now() AND pkce_challenge IS NULL`,
      [actor.token, actor.id, actor.space_id, new URL('/api/mcp', settings.origin).href, tokenId],
    );
    return rowCount === 1;
  }
  const approvalId = (d: Draft) =>
    createHash('sha256').update(d.nonce).digest('hex');
  async function files(actor: Actor, ids: string[]) {
    if (!ids.length) return [];
    const { rows } = await db.query<FileRef>(
      (actor.token ? aiTree : tree) +
        ` SELECT artcl_idntfr id,artcl_nm name,path,file_sz::float8 size,cn_ver_no revision,
    file_sha256 hash,s3_objt_key key,storage_id storage FROM tree WHERE artcl_idntfr=ANY($2::uuid[]) AND s3_objt_key IS NOT NULL ORDER BY artcl_idntfr`,
      [actor.space_id, ids],
    );
    if (
      rows.length !== ids.length ||
      rows.some(
        (f) => !Number.isSafeInteger(f.size) || /[\x00-\x1f\x7f]/.test(f.name),
      )
    )
      throw changed();
    if (rows.reduce((n, f) => n + f.size, 0) > maxBytes)
      throw new HttpError(413, '첨부파일 합계는 16 MiB까지 허용됩니다.');
    return rows;
  }
  async function prepare(actor: Actor, input: z.infer<typeof draftInput>) {
    expire();
    const { mode, source, connectionId, fileIds } = input;
    const reply = mode === 'reply' || mode === 'replyAll';
    if (
      (mode === 'new') === !!source ||
      (!reply && !input.to.length) ||
      (mode === 'new' && !input.subject) ||
      (reply && (input.to.length || input.cc.length || input.bcc.length))
    )
      throw invalid();
    const sender = await account(actor, connectionId, !!fileIds.length);
    if ((sender.multiple && !input.fromAddress) ||
        (input.fromAddress && input.fromAddress.toLowerCase() !== sender.address.toLowerCase()) ||
        (input.fromProvider && input.fromProvider !== sender.provider))
      throw new HttpError(400, '보내는 메일 서비스와 전체 이메일 주소를 확인해 주세요.');
    let { to, cc, bcc, subject, body: text } = input;
    let inReplyTo: string | undefined;
    if (source) {
      const original = await inbox.read(
        actor.id,
        { ...source, connectionId },
        true,
      );
      const subjectBase = original.subject
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/^(re|fw|fwd):\s*/i, '');
      subject ??= (reply ? 'Re: ' : 'Fwd: ') + subjectBase;
      if (reply) {
        const seen = new Set([sender.address.toLowerCase()]);
        function unique(values: unknown[]) {
          const list: string[] = [];
          for (const v of values) {
            const parsed = address.safeParse(v);
            if (!parsed.success) throw invalid();
            const k = parsed.data.toLowerCase();
            if (seen.has(k)) continue;
            list.push(parsed.data);
            seen.add(k);
          }
          return list;
        }
        to = unique(original.replyTo.length ? original.replyTo : original.from);
        if (mode === 'replyAll') cc = unique([...original.to, ...original.cc]);
        if (!to.length && cc.length) to = [cc.shift()!];
        if (
          original.messageId &&
          /^<[^<>\s\x00-\x1f]{1,500}>$/.test(original.messageId)
        )
          inReplyTo = original.messageId;
      } else {
        if (original.truncated)
          throw new HttpError(409, '원문이 잘려 있어 전달할 수 없습니다.');
        text +=
          '\n\n---- 전달된 메일 ----\n보낸 사람: ' +
          original.from.join(', ') +
          '\n날짜: ' +
          String(original.date ?? '') +
          '\n제목: ' +
          original.subject +
          '\n\n' +
          original.text;
      }
    }
    const all = [...to, ...cc, ...bcc].map((s) => s.toLowerCase());
    if (
      !to.length ||
      all.length > 30 ||
      new Set(all).size !== all.length ||
      !title.safeParse(subject).success
    )
      throw invalid();
    const refs = await files(actor, fileIds);
    const chatApproval = await chatAllowed(actor, sender.chat_send_token_id);
    if (
      drafts.size >= 100 ||
      [...drafts.values()].filter(
        (d) => d.owner.id === actor.id && d.state === 'pending',
      ).length >= 10
    )
      throw new HttpError(429, '대기 중인 초안을 먼저 정리하세요.');
    const id = randomUUID(),
      expires = Date.now() + validity;
    const d: Draft = {
      id,
      nonce: randomUUID(),
      owner: actor,
      connection: connectionId,
      provider: sender.provider,
      version: sender.send_version,
      attachmentVersion:
        actor.token && refs.length
          ? sender.drive_attachment_version
          : undefined,
      expires,
      chatApproval,
      mode,
      state: 'pending',
      files: refs,
      mail: {
        from: sender.address,
        to,
        cc,
        bcc,
        subject: subject!,
        text,
        ...(inReplyTo && { inReplyTo, references: inReplyTo }),
      },
    };
    // No await between consuming a receipt and publishing its only replacement.
    expire();
    if (input.replacesExpiredId) {
      const prior = receipt(actor,input.replacesExpiredId);
      if (!prior || !sameGrant(actor,prior.owner)) throw unavailable();
      if (!receiptStatus(input.replacesExpiredId,prior).canReplace)
        throw closed(input.replacesExpiredId,prior);
      if (fingerprint(d) !== prior.fingerprint)
        throw new HttpError(409, '기존 초안과 발신 계정, 내용 또는 첨부가 다릅니다. 변경 사항을 확인하세요.');
      prior.replacementId = id;
    }
    drafts.set(id, d);
    scheduleCleanup();
    return {
      id,
      state: d.state,
      approvalUrl: new URL('/?mailReview=' + id, settings.origin).href,
      ...deadline(expires),
      to,
      cc,
      bcc,
      subject,
      provider: d.provider,
      from: d.mail.from,
      mode: d.mode,
      body: d.mail.text,
      ...(d.chatApproval && { chatApprovalId: approvalId(d) }),
      files: refs.map((f) => ({
        name: f.name,
        path: f.path,
        size: f.size,
        revision: f.revision,
      })),
    };
  }
  function find(actor: Actor, id: string) {
    expire();
    const prior = receipt(actor,id);
    if (prior) throw closed(id,prior);
    const d = drafts.get(id);
    if (
      !d ||
      actor.id !== d.owner.id ||
      (d.files.length > 0 && actor.space_id !== d.owner.space_id) ||
      (actor.token && !sameGrant(actor,d.owner))
    )
      throw unavailable();
    return d;
  }
  const state = (d: Draft) => ({
    id: d.id,
    state: d.state,
    rejected: d.rejected,
  });
  const router = express.Router();
  const user = (res: express.Response): Actor => ({
    id: res.locals.user.id,
    space_id: res.locals.user.space_id,
  });
  router.post('/', async (req, res) => {
    const input = draftInput.safeParse(req.body);
    if (!input.success) throw invalid();
    res.status(201).json(await prepare(user(res), input.data));
  });
  // Resolve metadata only. The server reads bytes exclusively after the user confirms.
  async function checkDraft(d: Draft, chat = false) {
    const owner = await account(d.owner, d.connection, !!d.files.length);
    if (chat && (!d.chatApproval || !(await chatAllowed(d.owner, owner.chat_send_token_id))))
      throw new HttpError(403, '채팅 발송 권한을 확인하거나 웹에서 승인하세요.');
    const refs = await files(
      d.owner,
      d.files.map((f) => f.id),
    );
    ensureTime(d);
    if (
      owner.send_version !== d.version ||
      (d.owner.token &&
        d.files.length &&
        owner.drive_attachment_version !== d.attachmentVersion) ||
      owner.provider !== d.provider ||
      owner.address !== d.mail.from ||
      JSON.stringify(refs) !== JSON.stringify(d.files)
    )
      throw changed();
    return owner;
  }
  function review(d: Draft) {
    return {
      ...state(d),
      mode: d.mode,
      nonce: d.nonce,
      provider: d.provider,
      mail: d.mail,
      edited: !!d.edited,
      expiresAt: new Date(d.expires).toISOString(),
      files: d.files.map(({ id, path, size, revision }) => ({
        id,
        path,
        size,
        revision,
      })),
    };
  }
  router.get('/:id', async (req, res) => {
    const d = find(user(res), req.params.id);
    if (d.state !== 'pending') return res.json(state(d));
    await checkDraft(d);
    res.json(d.state === 'pending' ? review(d) : state(d));
  });
  // Browser-only edit. Keep the same owner, sender, thread, request ID and deadline.
  router.patch('/:id', async (req, res) => {
    const d = find(user(res), req.params.id);
    const parsed = editInput.safeParse(req.body);
    if (!parsed.success) throw invalid();
    const { nonce, to, cc, bcc, subject, body, fileIds } = parsed.data;
    const assertCurrent = () => {
      if (core ? !core.editable(Number(d.state==='pending'),Number(d.nonce===nonce),d.expires-Date.now())
        : d.state !== 'pending' || d.nonce !== nonce || d.expires <= Date.now())
        throw new HttpError(
          409,
          '초안이 변경되었거나 만료되었습니다. 최신 상태를 확인하세요.',
        );
    };
    assertCurrent();
    const addresses = [...to, ...cc, ...bcc].map((a) => a.toLowerCase());
    if (addresses.length > 30 || new Set(addresses).size !== addresses.length)
      throw new HttpError(
        400,
        '중복 주소를 제거하고 수신자를 30명 이내로 지정하세요.',
      );
    // A personal draft can be opened from a different workspace. Adding a
    // team file must still use the draft's original, authorized workspace.
    if (fileIds.length && (!d.owner.space_id || d.owner.space_id !== user(res).space_id))
      throw unavailable();
    const refs = await files(d.owner, fileIds);
    const owner = await account(
      d.owner,
      d.connection,
      !!(fileIds.length || d.files.length),
    );
    if (
      owner.send_version !== d.version ||
      owner.provider !== d.provider ||
      owner.address !== d.mail.from ||
      (d.attachmentVersion &&
        owner.drive_attachment_version !== d.attachmentVersion)
    )
      throw changed();
    for (const ref of refs) {
      const old = d.files.find((f) => f.id === ref.id);
      if (old && JSON.stringify(old) !== JSON.stringify(ref)) throw changed();
    }
    // A concurrent edit, cancellation or approval may have won while checking access.
    assertCurrent();
    d.mail = { ...d.mail, to, cc, bcc, subject, text: body };
    d.files = refs;
    d.attachmentVersion =
      d.owner.token && refs.length ? owner.drive_attachment_version : undefined;
    d.edited = true;
    d.nonce = randomUUID();
    res.json(review(d));
  });
  router.post('/:id', async (req, res) => {
    const d = find(user(res), req.params.id);
    if (d.state !== 'pending') return res.json(state(d));
    if (req.body?.nonce !== d.nonce) throw unavailable();
    if (req.body.action === 'reject') {
      d.state = 'rejected';
      return res.json(state(d));
    }
    if (req.body.action !== 'send' || req.body.confirm !== true)
      throw invalid();
    res.json(await sendDraft(d, false));
  });
  async function sendDraft(d: Draft, chat: boolean) {
    if (sending)
      throw new HttpError(
        409,
        '다른 메일을 발송 중입니다. 잠시 후 확인하세요.',
      );
    sending = true;
    d.state = 'sending';
    try {
      await checkDraft(d, chat);
      const attachments = [];
      for (const f of d.files) {
        const { s3, bucket } = await storageFor(settings, f.storage);
        const obj = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: f.key }),
          { abortSignal: AbortSignal.timeout(60000) },
        );
        if (!obj.Body || obj.ContentLength !== f.size) {
          if (obj.Body && 'destroy' in obj.Body) obj.Body.destroy();
          throw changed();
        }
        const content = Buffer.from(await obj.Body.transformToByteArray());
        if (
          content.length !== f.size ||
          (f.hash &&
            createHash('sha256').update(content).digest('hex') !== f.hash)
        )
          throw changed();
        attachments.push({ filename: f.name, content });
      }
      const row = await checkDraft(d, chat);
      ensureTime(d);
      const config = smtpEndpoint(row.provider, env)!;
      const pass = z
        .string()
        .parse(openSecret(env, mailContext(row), row.sealed_password));
      try {
        const result = await (settings.mailTransport ?? deliver)(
          { ...config, auth: { user: row.address, pass } },
          {
            mail: d.mail,
            attachments,
            messageId:
              '<' + d.id + '@' + new URL(settings.origin).hostname + '>',
            disableFileAccess: true,
            disableUrlAccess: true,
          },
        );
        d.rejected = result.rejected;
        d.state = result.accepted.length
          ? result.rejected.length
            ? 'partial'
            : 'accepted'
          : 'failed';
      } catch (e) {
        d.state =
          e instanceof Error &&
          'code' in e &&
          ['EAUTH', 'EENVELOPE'].includes(String(e.code))
            ? 'failed'
            : 'unknown';
      }
      return state(d);
    } catch (e) {
      d.state = e instanceof MailStatusError ? 'pending' : 'failed';
      throw e;
    } finally {
      sending = false;
      expire();
    }
  }
  return {
    router,
    prepare,
    approveChat: async (actor: Actor, id: string, confirmation: string) => {
      const d = find(actor, id);
      if (!actor.token || !d.chatApproval || d.edited || confirmation !== approvalId(d))
        throw changed();
      await account(actor, d.connection, !!d.files.length);
      if (d.state !== 'pending') return state(d);
      // The settings opt-in and exact draft approval are independent of web approval.
      // Recheck after any await before acquiring the shared send lock.
      ensureTime(d);
      if (d.edited || confirmation !== approvalId(d))
        throw changed();
      d.owner.token = actor.token;
      return sendDraft(d, true);
    },
    status: async (actor: Actor, id: string) => {
      expire();
      const prior = receipt(actor,id);
      if (prior) {
        await account(actor,prior.connection,false);
        return receiptStatus(id,prior);
      }
      const d = find(actor, id);
      await account(actor, d.connection, false);
      if (d.expires <= Date.now() && d.state !== 'sending') {
        expire();
        const result = receipt(actor,id);
        if (!result) throw unavailable();
        return receiptStatus(id,result);
      }
      return { id: d.id, ...deadline(d.expires), state: d.state, edited: !!d.edited };
    },
  };
}
