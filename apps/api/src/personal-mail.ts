import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { ImapFlow, type SearchObject, type FetchMessageObject } from 'imapflow';
import { convert } from 'html-to-text';
import { simpleParser } from 'mailparser';
import { z } from 'zod';
import { buffer } from 'node:stream/consumers';
import type { Settings } from './drive.js';
import { HttpError } from './drive-db.js';
import { openSecret, sealSecret } from '../../../scripts/recovery/storage.mjs';

const hosts = { naver: 'imap.naver.com', bizbee: 'api.mail.bizbee.co.kr' };
const provider = z.enum(['naver', 'bizbee']);
const folder = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .default('INBOX');
const term = z
  .string()
  .trim()
  .max(500)
  .regex(/^[^\x00-\x1f\x7f]*$/);
export const mailAccount = z.object({ connectionId: z.uuid() });
export const mailSearch = mailAccount.extend({
  folder,
  query: term.optional(),
  sender: term.optional(),
  since: z.iso.date().optional(),
  unreadOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export const mailRead = mailAccount.extend({
  folder,
  uid: z.number().int().min(1).max(0xffffffff),
  uidValidity: z.string().regex(/^(?:0|[1-9][0-9]{0,13})$/),
  messageRef: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe('When uidValidity is 0, pass the exact messageRef from this search result.'),
});
const register = z
  .object({
    provider,
    address: z
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    password: z.string().min(1).max(256),
  })
  .strict()
  .refine((v) => v.provider !== 'naver' || v.address.endsWith('@naver.com'));
type Connection = {
  id: string;
  account_id: string;
  provider: keyof typeof hosts;
  address: string;
  sealed_password: string;
  mcp_enabled: boolean;
};
const context = (row: Pick<Connection, 'account_id' | 'id' | 'provider' | 'address'>) =>
  JSON.stringify(['personal-mail', row.account_id, row.id, row.provider, row.address]);
const publicFields = 'id, provider, address, mcp_enabled AS "mcpEnabled"';
const maxBytes = 5 * 1024 * 1024;
const maxBodyBytes = 512 * 1024;
type MimePart = NonNullable<FetchMessageObject['bodyStructure']>;

function mimeParts(node: MimePart): { body: MimePart[]; attachments: string[] } {
  const name = node.dispositionParameters?.filename || node.parameters?.name;
  if (node.disposition === 'attachment' || name)
    return { body: [], attachments: [(name ?? '첨부 파일').slice(0, 255)] };
  if (node.type === 'text/plain' || node.type === 'text/html')
    return { body: node.part ? [node] : [], attachments: [] };
  const parts = (node.type.startsWith('multipart/') ? (node.childNodes ?? []) : []).map(mimeParts);
  const body =
    node.type === 'multipart/related' ? (parts[0]?.body ?? []) : parts.flatMap((part) => part.body);
  return { body, attachments: parts.flatMap((part) => part.attachments).slice(0, 50) };
}

function htmlText(html: string) {
  return convert(html, {
    wordwrap: false,
    limits: { maxInputLength: maxBytes, maxDepth: 100 },
    selectors: [
      { selector: 'img', format: 'skip' },
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
    ],
  }).trim();
}

async function readBody(
  client: ImapFlow,
  row: FetchMessageObject,
  uid: number,
  expectedRef?: string,
) {
  const parts = row.bodyStructure && mimeParts(row.bodyStructure);
  const part = parts?.body.find((item) => item.type === 'text/plain') ?? parts?.body[0];
  if (part?.part) {
    const download = await client.download(uid, part.part, {
      uid: true,
      maxBytes: maxBodyBytes + 1,
    });
    if (!download.content) throw new HttpError(404, '메일 본문을 찾을 수 없습니다.');
    const bytes = await buffer(download.content);
    if (expectedRef) {
      const current = await client.fetchOne(uid, { envelope: true }, { uid: true });
      if (!current || messageRef(current.envelope) !== expectedRef)
        throw new HttpError(409, '메일이 변경됐습니다. 다시 검색하세요.');
    }
    const body = bytes.subarray(0, maxBodyBytes).toString('utf8');
    return {
      text: part.type === 'text/html' ? htmlText(body) : body,
      limited: bytes.length > maxBodyBytes,
      attachments: parts?.attachments ?? [],
    };
  }

  if (row.size == null || row.size > maxBytes)
    throw new HttpError(413, '5 MiB를 넘고 본문을 분리할 수 없는 메일은 웹메일에서 확인하세요.');
  const content = await client.fetchOne(
    uid,
    { source: true, ...(expectedRef && { envelope: true }) },
    { uid: true },
  );
  if (!content || !content.source) throw new HttpError(404, '메일을 찾을 수 없습니다.');
  if (expectedRef && messageRef(content.envelope) !== expectedRef)
    throw new HttpError(409, '메일이 변경됐습니다. 다시 검색하세요.');
  if (content.source.length > maxBytes)
    throw new HttpError(413, '5 MiB를 넘는 메일은 웹메일에서 확인하세요.');
  if (!content.source.length) throw new HttpError(502, '메일 서버가 빈 원본을 반환했습니다.');
  const parsed = await simpleParser(content.source, {
    skipImageLinks: true,
    skipTextToHtml: true,
    maxHtmlLengthToParse: maxBytes,
  });
  return {
    text: parsed.text?.trim() ? parsed.text : parsed.html ? htmlText(parsed.html) : '',
    limited: false,
    attachments: parsed.attachments
      .slice(0, 50)
      .map((item) => (item.filename ?? '첨부 파일').slice(0, 255)),
  };
}

// Some providers return zero instead of a usable mailbox epoch. Bind reads to
// the envelope returned by the search as an additional check against UID reuse.
function messageRef(envelope: FetchMessageObject['envelope']) {
  if (!envelope?.messageId) return undefined;
  return createHash('sha256')
    .update(
      JSON.stringify([
        envelope.messageId,
        envelope.date,
        envelope.subject,
        envelope.from,
        envelope.to,
      ]),
    )
    .digest('hex');
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, '메일 연결 또는 검색 조건을 확인하세요.');
  return parsed.data;
}

export function personalMail(settings: Settings) {
  const { db } = settings;
  const env = settings.serverEnv ?? process.env;
  const configured = /^[a-f0-9]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? '');

  async function imap<T>(
    row: Pick<Connection, 'provider' | 'address'>,
    password: string,
    work: (client: ImapFlow) => Promise<T>,
  ) {
    const client = new ImapFlow({
      host: hosts[row.provider],
      port: 993,
      secure: true,
      auth: { user: row.address, pass: password },
      logger: false,
      maxLiteralSize: maxBytes,
      disableAutoIdle: true,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 12000,
    });
    client.on('error', () => {});
    const timer = setTimeout(() => client.close(), 20000).unref();
    try {
      await client.connect();
      return await work(client);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        '메일 서버에 연결하거나 조회하지 못했습니다. IMAP 설정과 앱 비밀번호를 확인하세요.',
      );
    } finally {
      clearTimeout(timer);
      client.close();
    }
  }
  async function list(owner: string, mcp = false) {
    const { rows } = await db.query(
      'SELECT ' +
        publicFields +
        ' FROM personal_mail_connection WHERE account_id=$1 AND (NOT $2 OR mcp_enabled) ORDER BY provider,address',
      [owner, mcp],
    );
    return rows;
  }
  async function use<T>(
    owner: string,
    id: string,
    mcp: boolean,
    work: (client: ImapFlow) => Promise<T>,
  ) {
    const {
      rows: [row],
    } = await db.query<Connection>(
      'SELECT * FROM personal_mail_connection WHERE id=$1 AND account_id=$2 AND (NOT $3 OR mcp_enabled)',
      [id, owner, mcp],
    );
    if (!row) throw new HttpError(404, '사용 가능한 메일 연결이 없습니다.');
    let password: string;
    try {
      password = z.string().parse(openSecret(env, context(row), row.sealed_password));
    } catch {
      throw new HttpError(503, '저장된 메일 연결을 열 수 없습니다. 연결을 다시 등록하세요.');
    }
    const result = await imap(row, password, work);
    const current = await db.query(
      'SELECT 1 FROM personal_mail_connection WHERE id=$1 AND account_id=$2 AND sealed_password=$3 AND (NOT $4 OR mcp_enabled)',
      [id, owner, row.sealed_password, mcp],
    );
    if (!current.rowCount) throw new HttpError(404, '메일 연결이 해제되었거나 변경됐습니다.');
    return result;
  }
  async function mailbox<T>(
    owner: string,
    args: { connectionId: string; folder: string },
    mcp: boolean,
    work: (client: ImapFlow, uidValidity: string) => Promise<T>,
  ) {
    return use(owner, args.connectionId, mcp, async (client) => {
      const lock = await client.getMailboxLock(args.folder, { readOnly: true });
      try {
        if (!client.mailbox) throw new HttpError(404, '메일함을 열 수 없습니다.');
        return await work(client, String(client.mailbox.uidValidity));
      } finally {
        lock.release();
      }
    });
  }
  const folders = (owner: string, args: z.infer<typeof mailAccount>, mcp = false) =>
    use(owner, args.connectionId, mcp, async (client) => ({
      folders: (await client.list()).filter((f) => !f.flags.has('\\Noselect')).map((f) => f.path),
    }));
  const search = (owner: string, args: z.infer<typeof mailSearch>, mcp = false) =>
    mailbox(owner, args, mcp, async (client, uidValidity) => {
      const criteria: SearchObject = {
        ...(args.query && { text: args.query }),
        ...(args.sender && { from: args.sender }),
        ...(args.since && { since: args.since }),
        ...(args.unreadOnly && { seen: false }),
      };
      const matches = await client.search(Object.keys(criteria).length ? criteria : { all: true }, {
        uid: true,
      });
      if (!matches) throw new HttpError(502, '메일 검색을 완료하지 못했습니다.');
      const ids = matches.sort((a, b) => b - a).slice(0, args.limit);
      const rows = ids.length ? await client.fetchAll(ids, { envelope: true }, { uid: true }) : [];
      return {
        connectionId: args.connectionId,
        folder: args.folder,
        uidValidity,
        totalMatches: matches.length,
        messages: rows
          .sort((a, b) => b.uid - a.uid)
          .map(({ uid, envelope }) => ({
            uid,
            ...(uidValidity === '0' && { messageRef: messageRef(envelope) }),
            subject: (envelope?.subject ?? '').slice(0, 500),
            from:
              envelope?.from
                ?.slice(0, 5)
                .map((f) => f.address?.slice(0, 320))
                .filter(Boolean) ?? [],
            date: envelope?.date ?? null,
          })),
      };
    });
  const read = (owner: string, args: z.infer<typeof mailRead>, mcp = false) =>
    mailbox(owner, args, mcp, async (client, uidValidity) => {
      if (uidValidity !== args.uidValidity)
        throw new HttpError(409, '메일함 식별자가 바뀌었습니다. 다시 검색하세요.');
      const row = await client.fetchOne(
        args.uid,
        { size: true, envelope: true, bodyStructure: true },
        { uid: true },
      );
      if (!row || row.size == null) throw new HttpError(404, '메일을 찾을 수 없습니다.');
      if (uidValidity === '0' && (!args.messageRef || messageRef(row.envelope) !== args.messageRef))
        throw new HttpError(
          409,
          '메일 식별 정보를 다시 확인할 수 없습니다. 검색 결과의 messageRef로 다시 조회하세요.',
        );
      const { text, limited, attachments } = await readBody(
        client,
        row,
        args.uid,
        uidValidity === '0' ? args.messageRef : undefined,
      );
      return {
        connectionId: args.connectionId,
        folder: args.folder,
        uid: args.uid,
        uidValidity,
        subject: (row.envelope?.subject ?? '').slice(0, 500),
        from:
          row.envelope?.from
            ?.slice(0, 5)
            .map((f) => f.address?.slice(0, 320))
            .filter(Boolean) ?? [],
        date: row.envelope?.date ?? null,
        text: text.slice(0, 30000),
        truncated: limited || text.length > 30000,
        attachments,
      };
    });

  const router = express.Router();
  router.use((_req, res, next) => {
    if (res.locals.user.status !== 'active') throw new HttpError(403, '활성 계정이 필요합니다.');
    next();
  });
  const owner = (res: express.Response): string => res.locals.user.id;
  router.get('/', async (_req, res) =>
    res.json({ configured, connections: await list(owner(res)) }),
  );
  router.post('/', async (req, res) => {
    if (!configured) throw new HttpError(503, '서버 암호화 키 설정이 필요합니다.');
    const input = validate(register, req.body);
    await imap(input, input.password, async () => undefined);
    const row = { ...input, id: randomUUID(), account_id: owner(res) };
    const sealed = sealSecret(env, context(row), input.password);
    const { rows } = await db.query(
      'INSERT INTO personal_mail_connection(id,account_id,provider,address,sealed_password) VALUES($1,$2,$3,$4,$5) RETURNING ' +
        publicFields,
      [row.id, row.account_id, row.provider, row.address, sealed],
    );
    res.status(201).json(rows[0]);
  });
  router.patch('/:id', async (req, res) => {
    const id = validate(z.uuid(), req.params.id);
    const { enabled } = validate(z.object({ enabled: z.boolean() }).strict(), req.body);
    const result = await db.query(
      'UPDATE personal_mail_connection SET mcp_enabled=$3 WHERE id=$1 AND account_id=$2 RETURNING ' +
        publicFields,
      [id, owner(res), enabled],
    );
    if (!result.rowCount) throw new HttpError(404, '메일 연결을 찾을 수 없습니다.');
    res.json(result.rows[0]);
  });
  router.delete('/:id', async (req, res) => {
    const id = validate(z.uuid(), req.params.id);
    const result = await db.query(
      'DELETE FROM personal_mail_connection WHERE id=$1 AND account_id=$2',
      [id, owner(res)],
    );
    if (!result.rowCount) throw new HttpError(404, '메일 연결을 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  router.post('/folders', async (req, res) =>
    res.json(await folders(owner(res), validate(mailAccount, req.body))),
  );
  router.post('/search', async (req, res) =>
    res.json(await search(owner(res), validate(mailSearch, req.body))),
  );
  router.post('/read', async (req, res) =>
    res.json(await read(owner(res), validate(mailRead, req.body))),
  );
  return { router, list, folders, search, read };
}
