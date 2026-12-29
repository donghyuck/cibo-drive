import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { createEntry, sha256 } from './drive-create.js';
import { objectStorage } from './object-storage.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';

async function fixture(t: TestContext) {
  const connectionString = process.env.DATABASE_URL!;
  for (const url of [connectionString, process.env.S3_ENDPOINT!])
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(url).hostname));
  const schema = 'ai_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Pool({ connectionString });
  await setup.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString,
    options: '-c search_path=' + schema,
  });
  const storage = objectStorage(process.env, db);
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const client = new Client({ name: 'ai-test', version: '1' });
  t.after(async () => {
    await client.close();
    server.close();
    server.closeAllConnections();
    try {
      for (const { key } of (
        await db.query(
          'SELECT s3_objt_key AS key FROM doc_artcl WHERE s3_objt_key IS NOT NULL UNION SELECT s3_objt_key FROM doc_artcl_ver UNION SELECT s3_objt_key::uuid FROM objt_del_wait',
        )
      ).rows)
        await storage.s3.send(
          new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
        );
    } finally {
      storage.closeStorage();
      await db.end();
      await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
      await setup.end();
    }
  });
  await migrate(db);
  app.use(
    '/api',
    driveRouter({
      db,
      origin,
      ...storage,
      clientId: 'fixture',
      masterSubject: 'owner',
      verify: async () => {
        throw Error();
      },
    }),
  );
  const root = (
    await db.query(
      'SELECT artcl_idntfr AS id FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1',
    )
  ).rows[0].id;
  async function actor(role: string) {
    const id = (
      await db.query(
        "INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('test',$1,$2,'active',$1) RETURNING acnt_idntfr AS id",
        [role, role + '@example.test'],
      )
    ).rows[0].id;
    await db.query(
      'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,$2)',
      [id, role],
    );
    const session = randomBytes(32).toString('base64url');
    await db.query(
      "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr) VALUES($1,$2,now()+interval '5 minutes',1)",
      [sha256(session), id],
    );
    const web = (path: string, body?: object) =>
      fetch(origin + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          origin,
          cookie: 'cibo_session=' + session,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    return { id, web };
  }
  const admin = await actor('admin'),
    editor = await actor('editor'),
    viewer = await actor('viewer');
  const token = 'cibo_mcp_' + randomBytes(32).toString('base64url');
  await db.query(
    "INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256,wrt_aprv_yn,edit_aprv_yn,original_read_yn,trash_aprv_yn) VALUES($1,1,'test',$2,true,true,true,true)",
    [editor.id, sha256(token)],
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  );
  const call = (name: string, args: object) =>
    client.callTool({ name, arguments: args as Record<string, unknown> });
  async function ok(name: string, args: object) {
    const result = await call(name, args);
    assert.ok(
      !result.isError,
      name + ' ' + JSON.stringify(result.structuredContent?.error),
    );
    return {...result.structuredContent,...result._meta} as Record<string, any>;
  }
  const denied = async (name: string, args: object) =>
    assert.ok((await call(name, args)).isError, name);
  const path = (id: string) => 'ai-folders/' + id;
  const policy = async (id: string) =>
    (await (await admin.web(path(id))).json()).policy;
  async function save(id: string, patch: object, who = admin, status = 200) {
    const response = await who.web(path(id), {
      ...(await policy(id)),
      ...patch,
    });
    assert.equal(response.status, status, await response.text());
  }
  return {
    db,
    storage,
    admin,
    editor,
    viewer,
    origin,
    root,
    ok,
    denied,
    save,
    token,
    call,
    client,
  };
}

test('AI work roots, delegated restrictions, blocked reads and live revocation', async (t) => {
  const { db, admin, editor, viewer, origin, root, ok, denied, save } =
    await fixture(t);
  const work = (
    await (await admin.web('folders', { parent: root, name: 'work' })).json()
  ).id;
  const child = (
    await (await admin.web('folders', { parent: work, name: 'child' })).json()
  ).id;
  await denied('create_folder', { parentId: work, name: 'outside' });
  await save(work, { mode: 'work' }, editor, 403);
  await save(work, { mode: 'work', managerId: viewer.id }, admin, 403);
  await save(work, { mode: 'work', managerId: editor.id });
  await save(work, { mode: 'work', version: null }, admin, 409);
  await save(child, { mode: 'work' }, editor, 403);
  await save(child, { mode: 'limit', delete: false }, editor);
  const nested = (
    await ok('create_folder', { parentId: child, name: 'nested' })
  ).id;
  const bytes = Buffer.from('restricted content');
  const upload = {
    parentId: nested,
    name: 'private.bin',
    size: bytes.length,
    sha256: sha256(bytes),
  };
  const put = (ticket: Record<string, any>) =>
    fetch(origin + '/api/mcp-uploads', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer ' + ticket.uploadToken,
        'content-type': 'application/octet-stream',
      },
      body: bytes,
    });
  const pending = await ok('prepare_file_upload', upload);
  await save(child, { create: false }, editor);
  assert.equal((await put(pending)).status, 403);
  await denied('prepare_file_upload', upload);
  await save(child, { create: true }, editor);
  const stored = await put(await ok('prepare_file_upload', upload));
  assert.equal(stored.status, 200);
  const fileId = (await stored.json()).id;
  await denied('preview_trash_action', { id: fileId, action: 'trash' });
  await denied('move_entry', {
    id: fileId,
    parent: root,
    expectedParent: nested,
  });
  await save(child, { delete: true }, editor);
  const preview = await ok('preview_trash_action', {
    id: fileId,
    action: 'trash',
  });
  const grant = await ok('prepare_file_download', { fileId });
  assert.equal(
    (
      await editor.web('files/' + fileId + '/notes', {
        title: 'private',
        body: 'blocked note',
      })
    ).status,
    201,
  );
  assert.equal(
    (await ok('search_document_notes', { query: 'private' })).results.length,
    1,
  );
  assert.equal(
    (await ok('search_files', { query: 'private' })).entries.length,
    1,
  );
  assert.equal(
    (await ok('list_folder', { folderId: work })).entries[0].file_count,
    1,
  );
  await save(child, { mode: 'blocked' }, editor);
  assert.equal((await ok('list_folder', { folderId: work })).entries.length, 0);
  assert.equal(
    (await ok('list_folder', { folderId: root })).entries[0].file_count,
    0,
  );
  assert.equal(
    (await ok('search_files', { query: 'private' })).entries.length,
    0,
  );
  assert.equal((await ok('connection_status', {})).files, 0);
  await denied('list_folder', { folderId: nested });
  await denied('create_folder', { name: 'child', parentId: work });
  assert.equal(
    (await ok('search_document_notes', { query: 'private' })).results.length,
    0,
  );
  for (const name of [
    'get_file_metadata',
    'read_file_text',
    'prepare_file_download',
    'list_file_versions',
  ])
    await denied(name, { fileId });
  assert.equal(
    (
      await fetch(grant.downloadUrl, {
        headers: { authorization: 'Bearer ' + grant.downloadToken },
      })
    ).status,
    403,
  );
  await denied('confirm_trash_action', {
    confirmationId: preview.confirmationId,
    confirmed: true,
  });
  assert.equal((await editor.web('files/' + fileId)).status, 200);
  await save(work, { managerId: null });
  await save(child, { mode: 'inherit' }, editor, 403);
  await save(child, { mode: 'inherit' });
  const trash = await ok('preview_trash_action', {
    id: fileId,
    action: 'trash',
  });
  await ok('confirm_trash_action', {
    confirmationId: trash.confirmationId,
    confirmed: true,
  });
  const restore = await ok('preview_trash_action', {
    id: fileId,
    action: 'restore',
  });
  await ok('confirm_trash_action', {
    confirmationId: restore.confirmationId,
    confirmed: true,
  });
  const movePending = await ok('prepare_file_upload', {
    ...upload,
    name: 'late.bin',
  });
  assert.equal(
    (await admin.web('entries/' + child + '/move', { parent: root })).status,
    204,
  );
  assert.equal((await put(movePending)).status, 403);
  await ok('get_file_metadata', { fileId });
  await denied('rename_entry', {
    id: fileId,
    expectedParent: nested,
    expectedName: upload.name,
    name: 'new.bin',
  });
  await save(work, { mode: 'inherit' });
  await denied('create_folder', { parentId: work, name: 'late' });
  assert.ok(
    (await db.query('SELECT * FROM ai_policy_history')).rows.length >= 7,
  );
});

test('MCP editor reapplies to a concurrent team version and never overwrites conflicts', async (t) => {
  const { db, storage, admin, editor, root, ok, denied, save } =
    await fixture(t);
  await save(root, { mode: 'work' });
  const initial = '일정: 월요일\n담당: 김\n상태: 대기\n';
  async function file(name: string, source = initial) {
    const settings = { db, ...storage };
    const actor = { id: admin.id, space_id: 1 };
    const { id } = await createEntry(
      settings,
      actor,
      root,
      name,
      Buffer.from(source),
    );
    const replace = (revision: number, body: string) =>
      createEntry(settings, actor, root, name, Buffer.from(body), undefined, {
        id,
        revision,
      });
    const prepare = async (
      draft: string,
      revision = 0,
      base = source,
      fallbackName?: string,
    ) => {
      const bytes = Buffer.from(draft);
      const ticket = await ok('prepare_file_replacement', {
        fileId: id,
        expectedName: name,
        expectedParent: root,
        revision,
        fallbackName,
        baseSha256: sha256(base),
        size: bytes.length,
        sha256: sha256(bytes),
      });
      return () =>
        fetch(ticket.uploadUrl, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + ticket.uploadToken,
            'Content-Type': 'application/octet-stream',
          },
          body: bytes,
        });
    };
    return {
      id,
      replace,
      prepare,
      read: async () => await (await editor.web('files/' + id)).text(),
    };
  }
  const note = await file('meeting.md');
  const draft = initial.replace('월요일', '화요일');
  const concurrent = initial.replace('김', '손');
  const submit = await note.prepare(draft);
  await note.replace(0, concurrent);
  const merged = draft.replace('김', '손');
  const [one, two] = await Promise.all([submit(), submit()]);
  const result = await one.json();
  assert.equal(one.status, 200, JSON.stringify(result));
  assert.deepEqual(await two.json(), result);
  assert.equal(result.reworked, true);
  assert.equal(result.appliedToRevision, 1);
  assert.equal(result.revision, 2);
  assert.equal(result.sha256, sha256(merged));
  assert.equal(await note.read(), merged);
  const versions = (await ok('list_file_versions', { fileId: note.id }))
    .versions;
  assert.deepEqual(
    versions.map((v: any) => v.sha256),
    [merged, concurrent, initial].map(sha256),
  );
  assert.equal(versions[0].authorEmail, 'editor@example.test');
  const conflict = await (
    await note.prepare(initial.replace('김', '박').replace('대기', '완료'))
  )();
  assert.equal(conflict.status, 409);
  const issue = await conflict.json();
  assert.equal(issue.code, 'CONTENT_CONFLICT');
  assert.deepEqual(issue.locations, [{ line: 2, endLine: 2 }]);
  assert.equal(await note.read(), merged);
  const mismatch = await (await note.prepare(draft, 2, 'not the original'))();
  assert.equal((await mismatch.json()).code, 'BASE_UNAVAILABLE');
  await note.replace(2, merged + 'v3');
  const atLimit = await (await note.prepare(initial.replace('대기', '완료')))();
  assert.equal(atLimit.status, 200, await atLimit.clone().text());
  assert.equal(await note.read(), merged.replace('대기', '완료') + 'v3');
  const stopped = await (await note.prepare(draft))();
  assert.equal((await stopped.json()).code, 'RETRY_LIMIT');
  const binary = await file('example.hwp', 'binary1');
  await binary.replace(0, 'binary2');
  const copy = await (await binary.prepare('binary3'))();
  assert.equal((await copy.json()).code, 'COPY_REQUIRED');
  const saveCopy = await binary.prepare(
    'binary3',
    0,
    'binary1',
    'example-수정본.hwp',
  );
  const receipt = await (await saveCopy()).json();
  assert.equal(receipt.savedAsCopy, true);
  assert.deepEqual(await (await saveCopy()).json(), receipt);
  assert.equal(
    await (await editor.web('files/' + receipt.id)).text(),
    'binary3',
  );
  assert.equal(await binary.read(), 'binary2');
  // Force real, independent writes between the object GET and the final DB check.
  const race = await file('race.txt', 'old\nowner0\n');
  const raceSubmit = await race.prepare('new\nowner0\n');
  await race.replace(0, 'old\nowner1\n');
  const { s3 } = await storage.resolveStorage(1);
  let changes = 0;
  s3.middlewareStack.add(
    (next, context) => async (args) => {
      const response = await next(args);
      if (context.commandName === 'GetObjectCommand' && changes < 3) {
        const revision = ++changes;
        await race.replace(revision, 'old\nowner' + (revision + 1) + '\n');
      }
      return response;
    },
    { step: 'initialize', name: 'concurrentWriter' },
  );
  try {
    const halted = await raceSubmit();
    const report = await halted.json();
    assert.equal(report.code, 'RETRY_LIMIT', JSON.stringify(report));
    assert.equal(report.currentRevision, 4);
    assert.equal(changes, 3);
  } finally {
    s3.middlewareStack.remove('concurrentWriter');
  }
  assert.equal(await race.read(), 'old\nowner4\n');
  const revoked = await note.prepare('new', 4, await note.read());
  await db.query('UPDATE mcp_acs_tkn SET original_read_yn=false');
  assert.equal((await revoked()).status, 403);
  assert.equal(
    (await ok('list_file_versions', { fileId: note.id })).currentRevision,
    4,
  );
});

test('grouped AI history, conflict choices, version pins and guarded rollback', async (t) => {
  const { admin, editor, viewer, db, storage, root, ok, save } =
    await fixture(t);
  await save(root, { mode: 'work' });
  assert.equal(
    (await viewer.web('ai-jobs/retention', { keep: 1 })).status,
    403,
  );
  assert.equal((await admin.web('ai-jobs/retention', { keep: 1 })).status, 204);
  const { jobId } = await ok('start_ai_job', { title: '회의록 반영' });
  const actor = { id: admin.id, space_id: 1 };
  const original = Buffer.from('a\nb\nc\n'),
    peer = Buffer.from('x\nb\nc\n');
  const { id } = await createEntry(
    { db, ...storage },
    actor,
    root,
    'notes.md',
    original,
  );
  async function upload(data: Buffer, replace: boolean) {
    const ticket = await ok(
      replace ? 'prepare_file_replacement' : 'prepare_file_upload',
      {
        jobId,
        size: data.length,
        sha256: sha256(data),
        ...(replace
          ? {
              fileId: id,
              expectedName: 'notes.md',
              expectedParent: root,
              revision: 0,
              baseSha256: sha256(original),
            }
          : { name: 'log.md', parentId: root }),
      },
    );
    return fetch(ticket.uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + ticket.uploadToken,
        'Content-Type': 'application/octet-stream',
      },
      body: data,
    });
  }
  await createEntry(
    { db, ...storage },
    actor,
    root,
    'notes.md',
    peer,
    undefined,
    { id, revision: 0 },
  );
  const draft = Buffer.from('y\nb\nnew\n');
  const conflict = await (await upload(draft, true)).json();
  assert.equal(conflict.code, 'CONTENT_CONFLICT');
  const url = 'ai-jobs/conflict/' + conflict.reviewId;
  assert.equal((await admin.web(url)).status, 409);
  const review = await (await editor.web(url)).json();
  assert.equal(review.items[0].base, 'a\n');
  const choice = {
    revision: 1,
    choices: { [review.items[0].key]: 'team' },
    confirmed: true,
  };
  const response = await editor.web(url, choice);
  assert.equal(response.status, 200, await response.text());
  assert.equal((await editor.web(url, choice)).status, 409);
  assert.equal(await (await editor.web('files/' + id)).text(), 'x\nb\nnew\n');
  const added = await (await upload(Buffer.from('one'), false)).json();
  const history = await (await editor.web('ai-jobs/folder/' + root)).json();
  assert.equal(history.jobs[0].id, jobId);
  assert.equal(history.jobs[0].changes.length, 2);
  assert.equal((await ok('get_ai_job', { jobId })).changes.length, 2);
  await createEntry(
    { db, ...storage },
    actor,
    root,
    'log.md',
    Buffer.from('peer'),
    undefined,
    { id: added.id, revision: 0 },
  );
  const restore = {
    confirmed: true,
    events: history.jobs[0].changes.map((e: any) => e.id),
  };
  assert.equal(
    (await viewer.web('ai-jobs/' + jobId + '/restore', restore)).status,
    403,
  );
  const out = await (
    await editor.web('ai-jobs/' + jobId + '/restore', restore)
  ).json();
  assert.deepEqual(
    out.results.map((r: any) => r.restored),
    [false, true],
  );
  assert.equal(await (await editor.web('files/' + id)).text(), peer.toString());
  assert.equal(await (await editor.web('files/' + added.id)).text(), 'peer');
});

test('ChatGPT text tools challenge limited OAuth and check folder, revision and job', async (t) => {
  const { db, admin, root, call, client, save, ok, denied } = await fixture(t);
  const work = (
    await (await admin.web('folders', { parent: root, name: 'trial' })).json()
  ).id;
  await save(work, { mode: 'work' });
  await db.query(
    "UPDATE mcp_acs_tkn SET oauth_clnt_id='cibo-chatgpt',wrt_aprv_yn=false,edit_aprv_yn=false,trash_aprv_yn=false,original_read_yn=false",
  );
  const input = { parentId: work, name: '변경.md', text: '검증 시작' };
  const tools = (await client.listTools()).tools;
  assert.ok(
    tools.find((t) => t.name === 'create_team_text')?._meta?.securitySchemes,
  );
  const blocked = await call('create_team_text', input);
  assert.equal(blocked.isError, true);
  assert.match(
    JSON.stringify(blocked._meta),
    /mcp\/www_authenticate.*documents:write/,
  );
  assert.equal(
    (await db.query('SELECT FROM doc_artcl WHERE up_artcl_idntfr=$1', [work]))
      .rowCount,
    0,
  );
  await db.query('UPDATE mcp_acs_tkn SET wrt_aprv_yn=true');
  await denied('create_team_text', { ...input, parentId: root });
  await denied('create_team_text', { ...input, name: 'data.exe' });
  const saved = await ok('create_team_text', input);
  await denied('create_team_text', input);
  const edit = {
    ...input,
    fileId: saved.fileId,
    revision: 0,
    jobId: saved.jobId,
    text: '검증 완료',
  };
  assert.match(
    JSON.stringify((await call('replace_team_text', edit))._meta),
    /documents:edit/,
  );
  await db.query('UPDATE mcp_acs_tkn SET edit_aprv_yn=true');
  const replacement = await ok('replace_team_text', edit);
  assert.equal(replacement.revision, 1);
  await denied('replace_team_text', { ...edit, text: 'stale' });
  assert.equal(
    (await ok('get_ai_job', { jobId: saved.jobId })).changes.length,
    2,
  );
  await save(work, { mode: 'blocked' });
  await denied('replace_team_text', { ...edit, revision: 1, text: 'blocked' });
});

test('approved workbook cell edits keep concurrent changes, protect formulas and never grant download', async (t) => {
  const { db, storage, root, admin, editor, ok, denied, save } =
    await fixture(t);
  await db.query(
    "UPDATE mcp_acs_tkn SET oauth_clnt_id='cibo-chatgpt',original_read_yn=false",
  );
  const cwd = fileURLToPath(new URL('../extraction/', import.meta.url));
  const example = (owner: string) =>
    execFileSync(
      process.env.CIBO_EXTRACT_PYTHON ?? cwd + '.venv/bin/python',
      [
        '-c',
        'from test_rework import workbook;import sys;sys.stdout.buffer.write(workbook(owner=sys.argv[1]))',
        owner,
      ],
      { cwd },
    );
  const settings = { db, ...storage };
  const user = { id: admin.id, space_id: 1 };
  const name = 'WBS.xlsx';
  const { id } = await createEntry(
    settings,
    user,
    root,
    name,
    example('original'),
  );
  const edit = {
    fileId: id,
    parentId: root,
    name,
    revision: 0,
    cells: [{ sheet: '일정', cell: 'A1', expected: 10, value: 12 }],
  };
  await denied('apply_workbook_cells', edit);
  await save(root, { mode: 'work' });
  await createEntry(settings, user, root, name, example('other'), undefined, {
    id,
    revision: 0,
  });
  const result = await ok('apply_workbook_cells', edit);
  assert.equal(result.saved, true, JSON.stringify(result));
  assert.equal(result.revision, 2);
  assert.ok(result.reworked);
  const data = Buffer.from(
    await (await editor.web('files/' + id)).arrayBuffer(),
  );
  assert.equal(sha256(data), result.sha256);
  execFileSync(
    process.env.CIBO_EXTRACT_PYTHON ?? cwd + '.venv/bin/python',
    [
      '-c',
      'from rework import unpack;import sys;b=unpack(sys.stdin.buffer.read());assert b"other" in b["xl/sharedStrings.xml"] and b"<v>12</v>" in b["xl/worksheets/sheet1.xml"] and b"A1*2" in b["xl/worksheets/sheet1.xml"]',
    ],
    { cwd, input: data },
  );
  await denied('prepare_file_download', { fileId: id });
  const clash = await ok('apply_workbook_cells', {
    ...edit,
    cells: [{ ...edit.cells[0], value: 13 }],
  });
  assert.equal(clash.code, 'CONTENT_CONFLICT');
  const formula = await ok('apply_workbook_cells', {
    ...edit,
    revision: 2,
    cells: [{ ...edit.cells[0], cell: 'B1' }],
  });
  assert.equal(formula.saved, false);
  assert.equal(
    (await ok('list_file_versions', { fileId: id })).currentRevision,
    2,
  );
});

test('rollback of a multi-edit job preserves a peer version and does not partly undo a protected creation', async (t) => {
  const { db, editor, admin, storage, root, save, ok } = await fixture(t);
  await save(root, { mode: 'work', delete: true });
  const { jobId } = await ok('start_ai_job', { title: '일괄 검토' });
  const add = await ok('create_team_text', {
    parentId: root,
    name: 'new.md',
    text: 'new',
    jobId,
  });
  const original = await createEntry(
    { db, ...storage },
    { id: admin.id, space_id: 1 },
    root,
    'old.md',
    Buffer.from('original'),
  );
  for (const revision of [0, 1]) {
    for (const [fileId, name] of [
      [add.fileId, 'new.md'],
      [original.id, 'old.md'],
    ]) {
      await ok('replace_team_text', {
        fileId,
        name,
        parentId: root,
        revision,
        text: name + revision,
        jobId,
      });
    }
  }
  const rows = (
    await (await editor.web('ai-jobs/folder/' + root)).json()
  ).jobs.find((j: any) => j.id === jobId).changes;
  assert.equal(rows.length, 5);
  await save(root, { delete: false });
  const undo = async () =>
    await (
      await editor.web('ai-jobs/' + jobId + '/restore', {
        confirmed: true,
        events: rows.map((r: any) => r.id),
      })
    ).json();
  const partial = await undo();
  assert.equal(partial.results.filter((r: any) => r.restored).length, 2);
  assert.equal(
    await (await editor.web('files/' + original.id)).text(),
    'original',
  );
  assert.equal(
    await (await editor.web('files/' + add.fileId)).text(),
    'new.md1',
  );
  await save(root, { delete: true });
  const done = await undo();
  assert.equal(done.results.filter((r: any) => r.restored).length, 3);
  assert.equal((await editor.web('files/' + add.fileId)).status, 404);
  assert.equal((await undo()).results.length, 0);
});

test('admin can designate new work folders without server configuration, without granting deletes or other roots', async (t) => {
  const { admin, save, db, root, ok, denied } = await fixture(t);
  const folder = async (name: string) =>
    (await (await admin.web('folders', { parent: root, name })).json()).id;
  const a = await folder('trial'),
    b = await folder('project'),
    outside = await folder('other');
  const previous = process.env.CIBO_AI_TRIAL_ROOT;
  process.env.CIBO_AI_TRIAL_ROOT = [a, b].join(',');
  try {
    for (const f of [a, b]) {
      await save(f, {
        mode: 'work',
        create: true,
        update: true,
        delete: false,
      });
      const id = (await ok('create_folder', { parentId: f, name: 'nested' }))
        .id;
      const {
        rows: [r],
      } = await db.query(
        "SELECT ai_allowed(1,$1,'create') AS add,ai_allowed(1,$1,'update') AS edit,ai_allowed(1,$1,'delete') AS remove",
        [id],
      );
      assert.deepEqual(r, { add: true, edit: true, remove: false });
      await denied('preview_trash_action', { id, action: 'trash' });
    }
    await denied('create_folder', { parentId: outside, name: 'forbidden' });
    await save(outside, {
      mode: 'work',
      create: true,
      update: false,
      delete: false,
    });
    await ok('create_folder', { parentId: outside, name: 'allowed' });
  } finally {
    if (previous === undefined) delete process.env.CIBO_AI_TRIAL_ROOT;
    else process.env.CIBO_AI_TRIAL_ROOT = previous;
  }
});

test('Dot scoped original, Office edits and work-folder version storage', async (t) => {
  const { db, storage, admin, editor, root, ok, denied, client, save } =
    await fixture(t);
  const work = (
    await (
      await admin.web('folders', { parent: root, name: 'Dot 저장 검증' })
    ).json()
  ).id;
  await db.query(
    "UPDATE mcp_acs_tkn SET oauth_clnt_id='cibo-chatgpt',original_read_yn=false,trash_aprv_yn=false,acnt_idntfr=$1",
    [admin.id],
  );
  const tools = (await client.listTools()).tools;
  const generated = tools.find((t) => t.name === 'save_generated_file')!;
  assert.deepEqual(generated._meta?.['openai/fileParams'], ['file']);
  const fschema = generated.inputSchema.properties!.file as any;
  assert.deepEqual(fschema.required.sort(), ['download_url', 'file_id']);
  assert.deepEqual(Object.keys(fschema.properties).sort(), [
    'download_url',
    'file_id',
    'file_name',
    'mime_type',
  ]);
  const actor = { id: admin.id, space_id: 1 };
  const seed = execFileSync('python3', [
    '-c',
    `import io,zipfile,sys
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 z.writestr("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>검토 전</w:t></w:r></w:p></w:body></w:document>')
 z.writestr("word/media/photo.png",b"fixture")
sys.stdout.buffer.write(b.getvalue())`,
  ]);
  const item = await createEntry(
    { db, ...storage },
    actor,
    work,
    '샘플.docx',
    seed,
  );
  const fileId = item.id;
  await denied('get_original_file', { fileId });
  await save(work, {
    mode: 'work',
    create: true,
    update: true,
    delete: false,
    chatgptOriginals: true,
  });
  const allowed = await ok('get_workspace_permissions', { itemId: work });
  assert.ok(
    allowed.canCreate &&
      allowed.canUpdate &&
      allowed.canReadOriginal &&
      !allowed.canDelete,
  );
  assert.equal(
    (await ok('get_workspace_permissions', {})).workFolders[0].id,
    work,
  );
  assert.equal(
    (await ok('get_workspace_permissions', { itemId: root })).canReadOriginal,
    false,
  );
  const original = await ok('get_original_file', { fileId });
  assert.equal(original.text, '검토 전');
  assert.equal(original.source.sha256, sha256(seed));
  const raw = await ok('get_original_file', { fileId, format: 'base64' });
  assert.deepEqual(Buffer.from(raw.base64, 'base64'), seed);
  await db.query('UPDATE mcp_acs_tkn SET acnt_idntfr=$1', [editor.id]);
  await denied('get_original_file', { fileId });
  await db.query('UPDATE mcp_acs_tkn SET acnt_idntfr=$1', [admin.id]);
  const edit = {
    source: original.source,
    edits: [{ before: '검토 전', after: '검토 완료' }],
  };
  await denied('save_file_version', {
    ...edit,
    source: { ...original.source, sha256: '0'.repeat(64) },
  });
  const copy = await ok('save_file_as', { ...edit, copyName: '개선본.docx' });
  assert.ok(copy.savedAsCopy && copy.fileId !== fileId);
  assert.equal((await ok('get_original_file', { fileId })).text, '검토 전');
  const saved = await ok('save_file_version', {
    ...edit,
    edits: [{ before: '검토 전', after: '원본 검토 완료' }],
  });
  assert.equal(saved.revision, 1);
  assert.equal(
    (await ok('get_original_file', { fileId })).text,
    '원본 검토 완료',
  );
  await denied('save_file_version', edit);
  const previous = await db.query(
    'SELECT file_sha256 FROM doc_artcl_ver WHERE artcl_idntfr=$1 AND cn_ver_no=0',
    [fileId],
  );
  assert.equal(previous.rows[0].file_sha256, sha256(seed));
  const { receiveFile } = await import('./dot-files.js');
  const mock = async () => new Response(Buffer.from('generated'));
  assert.equal(
    (
      await receiveFile(
        { file_id: 'f', download_url: 'https://files.oaiusercontent.com/file' },
        mock,
      )
    ).toString(),
    'generated',
  );
  await assert.rejects(
    receiveFile(
      { file_id: 'f', download_url: 'https://oaiusercontent.com.invalid/file' },
      mock,
    ),
  );
  await save(work, { chatgptOriginals: false });
  await denied('get_original_file', { fileId });
});
