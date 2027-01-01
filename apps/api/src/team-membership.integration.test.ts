import {joinTeam} from './team-invite.fixture.test.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { previewLink } from './evidence-search.js';
import { objectStorage } from './object-storage.js';

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

test(
  'team scopes preserve legacy OCI access and recheck membership on existing web and MCP sessions',
  { timeout: 60000 },
  async (t) => {
    for (const address of [process.env.DATABASE_URL!, process.env.S3_ENDPOINT!])
      assert.ok(['127.0.0.1', 'localhost'].includes(new URL(address).hostname));
    let closeBrowser: (() => Promise<void>) | undefined;
    let closeMcp: (() => Promise<void>) | undefined;
    let closeServer: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await closeBrowser?.();
      } finally {
        try {
          await closeMcp?.();
        } finally {
          await closeServer?.();
        }
      }
    });
    const run = randomUUID().replaceAll('-', '');
    const schema = 'membership_' + run;
    const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      options: '-c search_path=' + schema,
    });
    t.after(async () => {
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).sort())
      if (/^\d{3}-.+\.sql$/.test(file) && file.slice(0, 3) < '033')
        await db.query(await readFile(new URL(file, migrations), 'utf8'));

    const root = (
      await db.query(
        'SELECT artcl_idntfr AS id FROM doc_artcl WHERE doc_space_idntfr=1 AND up_artcl_idntfr IS NULL',
      )
    ).rows[0].id as string;
    const legacy = {
      id: randomUUID(),
      key: randomUUID(),
      oldKey: randomUUID(),
      name: '기존 운영 자료.md',
      current: '운영 자료의 기존 인용 근거입니다.',
      old: '이전 버전에서 보존한 원문입니다.',
    };
    const bucket = 'legacy-team-' + run;
    const otherBucket = 'other-team-' + run;
    const storage = objectStorage({ ...process.env, S3_BUCKET: bucket }, db);
    for (const Bucket of [bucket, otherBucket])
      await storage.s3.send(new CreateBucketCommand({ Bucket }));
    t.after(async () => {
      for (const Bucket of [bucket, otherBucket]) {
        const { Contents } = await storage.s3.send(
          new ListObjectsV2Command({ Bucket }),
        );
        for (const item of Contents ?? [])
          await storage.s3.send(
            new DeleteObjectCommand({ Bucket, Key: item.Key }),
          );
        await storage.s3.send(new DeleteBucketCommand({ Bucket }));
      }
      storage.closeStorage();
    });
    for (const [Key, Body] of [
      [legacy.key, legacy.current],
      [legacy.oldKey, legacy.old],
    ])
      await storage.s3.send(
        new PutObjectCommand({ Bucket: bucket, Key, Body }),
      );
    await db.query(
      `INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key,file_sz,file_sha256,cn_ver_no,storage_id)
     VALUES ($1,1,$2,$3,$4,$5,$6,1,1)`,
      [
        legacy.id,
        root,
        legacy.name,
        legacy.key,
        Buffer.byteLength(legacy.current),
        sha256(legacy.current),
      ],
    );
    await db.query(
      `INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,s3_objt_key,file_sz,file_sha256,storage_id)
     VALUES ($1,0,$2,$3,$4,1)`,
      [
        legacy.id,
        legacy.oldKey,
        Buffer.byteLength(legacy.old),
        sha256(legacy.old),
      ],
    );
    await db.query(
      "INSERT INTO doc_artcl_txt(artcl_idntfr,prcs_stts_cd,src_sctn_list) VALUES($1,'ready',$2)",
      [
        legacy.id,
        JSON.stringify([
          { unit: 'line', start: 1, end: 1, text: legacy.current },
        ]),
      ],
    );
    await db.query(
      "INSERT INTO doc_space(doc_space_idntfr,doc_space_nm) VALUES(2,'다른 팀')",
    );
    const otherStore = (
      await db.query(
        "INSERT INTO object_storage(display_name,provider,connection_state) VALUES('다른 팀 OCI','oci','active') RETURNING storage_id",
      )
    ).rows[0].storage_id as number;
    const otherRoot = randomUUID();
    await db.query(
      "INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,storage_id,artcl_nm) VALUES($1,2,$2,'다른 팀 루트')",
      [otherRoot, otherStore],
    );

    const other = {
      id: randomUUID(),
      key: randomUUID(),
      name: '다른 팀 자료.md',
      text: '다른 팀에서만 열 수 있는 인용 근거입니다.',
    };
    await storage.s3.send(
      new PutObjectCommand({
        Bucket: otherBucket,
        Key: other.key,
        Body: other.text,
      }),
    );
    await db.query(
      `INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,up_artcl_idntfr,storage_id,artcl_nm,s3_objt_key,file_sz,file_sha256)
       VALUES($1,2,$2,$3,$4,$5,$6,$7)`,
      [
        other.id,
        otherRoot,
        otherStore,
        other.name,
        other.key,
        Buffer.byteLength(other.text),
        sha256(other.text),
      ],
    );
    await db.query(
      "INSERT INTO doc_artcl_txt(artcl_idntfr,prcs_stts_cd,src_sctn_list) VALUES($1,'ready',$2)",
      [
        other.id,
        JSON.stringify([{ unit: 'line', start: 1, end: 1, text: other.text }]),
      ],
    );

    async function account(
      subject: string,
      role: string,
      team: number | null,
      purge = false,
    ) {
      const {
        rows: [{ id }],
      } = await db.query(
        `INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd)
       VALUES('https://accounts.google.com',$1,$2,'active',$3) RETURNING acnt_idntfr AS id`,
        [subject, subject + '@example.test', role],
      );
      const session = randomBytes(32).toString('hex');
      const token = 'cibo_mcp_' + randomBytes(32).toString('base64url');
      await db.query(
        "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt) VALUES($1,$2,now()+interval '10 minutes')",
        [sha256(session), id],
      );
      if (team) {
        await db.query(
          'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,trash_purge_yn) VALUES($1,$2,$3)',
          [id, team, purge],
        );
        await db.query(
          "INSERT INTO mcp_acs_tkn(acnt_idntfr,doc_space_idntfr,tkn_nm,tkn_sha256) VALUES($1,$2,'legacy-test',$3)",
          [id, team, sha256(token)],
        );
      }
      return { id: id as string, session, token };
    }
    const owner = await account('owner', 'admin', 1);
    const viewer = await account('viewer', 'viewer', 1);
    const editor = await account('editor', 'editor', 2, true);
    const outsider = await account('outsider', 'viewer', null);

    const identity = async () =>
      (
        await db.query(
          `SELECT 'current' AS kind,artcl_idntfr,cn_ver_no,storage_id,s3_objt_key,file_sha256
        FROM doc_artcl WHERE artcl_idntfr=$1 UNION ALL
        SELECT 'retained',artcl_idntfr,cn_ver_no,storage_id,s3_objt_key,file_sha256
        FROM doc_artcl_ver WHERE artcl_idntfr=$1 ORDER BY cn_ver_no`,
          [legacy.id],
        )
      ).rows;
    const before = await identity();
    await Promise.all([migrate(db), migrate(db)]);
    assert.deepEqual(await identity(), before);
    assert.deepEqual(
      (
        await db.query(
          'SELECT storage_id,owner_space_idntfr FROM object_storage ORDER BY storage_id',
        )
      ).rows,
      [
        { storage_id: 1, owner_space_idntfr: 1 },
        { storage_id: otherStore, owner_space_idntfr: 2 },
      ],
    );
    const { rows: memberships } = await db.query(
      'SELECT acnt_idntfr,doc_space_idntfr,team_role_cd,trash_purge_yn,default_yn FROM doc_space_acs_authrt',
    );
    for (const [user, team, role, purge] of [
      [owner, 1, 'admin', false],
      [viewer, 1, 'viewer', false],
      [editor, 2, 'editor', true],
    ] as const)
      assert.deepEqual(
        memberships.find((row) => row.acnt_idntfr === user.id),
        {
          acnt_idntfr: user.id,
          doc_space_idntfr: team,
          team_role_cd: role,
          trash_purge_yn: purge,
          default_yn: true,
        },
      );
    assert.equal(memberships.length, 3);

    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn) VALUES($1,2,'editor',false),($2,2,'admin',false),($3,2,'viewer',false)",
      [owner.id, viewer.id, outsider.id],
    );
    await assert.rejects(
      db.query(
        'UPDATE doc_space_acs_authrt SET default_yn=true WHERE acnt_idntfr=$1 AND doc_space_idntfr=2',
        [viewer.id],
      ),
      { code: '23505' },
    );

    const app = express();
    const listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    closeServer = () =>
      new Promise<void>((done) => {
        listener.close(() => done());
        listener.closeAllConnections();
      });
    const origin =
      'http://127.0.0.1:' + (listener.address() as AddressInfo).port;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        resolveStorage: (id) =>
          id === otherStore
            ? { s3: storage.s3, bucket: otherBucket }
            : storage.resolveStorage(id),
        db,
        origin,
        clientId: 'fixture',
        masterSubject: 'owner',
        verify: async () => {
          throw Error('Fixture uses pre-migration sessions');
        },
      }),
    );
    app.use(express.static('apps/web/out'));
    const web = (user: typeof owner, route: string, data?: object) =>
      fetch(origin + '/api/' + route, {
        ...(data && { method: 'POST', body: JSON.stringify(data) }),
        headers: {
          Cookie: 'cibo_session=' + user.session,
          Origin: origin,
          'Content-Type': 'application/json',
        },
      });
    assert.equal((await (await web(owner, 'me')).json()).space_id, 1);
    assert.equal((await (await web(editor, 'me')).json()).space_id, 2);
    assert.equal((await (await web(editor, 'me')).json()).purge, true);
    assert.equal((await web(outsider, 'storage-roots')).status, 403);
    assert.deepEqual(
      (await (await web(owner, 'storage-roots')).json()).map(
        (r: { id: string }) => r.id,
      ),
      [root],
    );
    assert.deepEqual(
      (await (await web(editor, 'storage-roots')).json()).map(
        (r: { id: string }) => r.id,
      ),
      [otherRoot],
    );
    assert.equal((await web(editor, 'files/' + legacy.id)).status, 404);
    assert.equal(
      await (await web(viewer, 'files/' + legacy.id)).text(),
      legacy.current,
    );
    const sharePath='files/'+legacy.id+'/shares';
    const shareSettings={expiresAt:new Date(Date.now()+3600000).toISOString(),allowDownload:true};
    assert.equal((await web(editor,sharePath,shareSettings)).status,404);
    assert.equal((await web(editor,sharePath)).status,404);
    assert.equal((await web(viewer,sharePath,shareSettings)).status,403);
    const shared=await (await web(owner,sharePath,shareSettings)).json();
    const externalDownload=()=>fetch(origin+'/api/shared/download',{
      method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({token:shared.path.split('#')[1]}),
    });
    assert.equal(await (await externalDownload()).text(),legacy.current);
    const versionPath = 'files/' + legacy.id + '/versions';
    const versions = (await (await web(viewer, versionPath)).json()).versions;
    assert.deepEqual(
      versions.map((v: { revision: number; sha256: string }) => [
        v.revision,
        v.sha256,
      ]),
      [
        [1, sha256(legacy.current)],
        [0, sha256(legacy.old)],
      ],
    );
    assert.equal(
      (
        await web(viewer, versionPath + '/restore', {
          sourceRevision: 0,
          expectedRevision: 1,
        })
      ).status,
      403,
    );

    const pending = (
      await db.query(
        "INSERT INTO object_storage(display_name,provider,connection_state,owner_space_idntfr) VALUES('다른 팀 시험 OCI','oci','verified',2) RETURNING storage_id",
      )
    ).rows[0].storage_id;
    assert.equal(
      (await web(owner, 'admin/storage/' + pending + '/activate', {})).status,
      200,
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT doc_space_idntfr FROM doc_artcl WHERE storage_id=$1 AND up_artcl_idntfr IS NULL',
          [pending],
        )
      ).rows,
      [{ doc_space_idntfr: 2 }],
    );

    const client = new Client({ name: 'legacy-token-fixture', version: '1' });
    closeMcp = () => client.close();
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + viewer.token } },
      }),
    );
    const source = await client.callTool({
      name: 'read_file_text',
      arguments: { fileId: legacy.id },
    });
    assert.equal(source.isError ?? false, false);
    assert.equal(
      (source.structuredContent?.segments as { text: string }[])[0].text,
      legacy.current,
    );

    const browser = await chromium.launch({ channel: 'chrome' });
    closeBrowser = () => browser.close();
    const context = await browser.newContext({locale:'ko-KR'});
    await context.addCookies([
      {
        name: 'cibo_session',
        value: viewer.session,
        domain: '127.0.0.1',
        path: '/api',
        httpOnly: true,
      },
    ]);
    const page = await context.newPage();
    const link = previewLink(
      origin,
      legacy.id,
      0,
      0,
      [...legacy.current].length,
      1,
      true,
    );
    await page.goto(link);
    await page
      .locator('.markdown-paper [data-citation="true"]')
      .filter({ hasText: legacy.current })
      .first()
      .waitFor();

    assert.equal(
      (
        await web(owner, versionPath + '/restore', {
          sourceRevision: 0,
          expectedRevision: 1,
        })
      ).status,
      200,
    );
    assert.equal((await externalDownload()).status,403);
    assert.equal(
      await (await web(viewer, 'files/' + legacy.id)).text(),
      legacy.old,
    );
    assert.equal(
      (
        await web(owner, 'admin/accounts/' + viewer.id, {
          status: 'active',
          role: 'viewer',
          access: false,
        })
      ).status,
      204,
    );
    assert.equal((await web(viewer, 'files/' + legacy.id)).status, 403);
    await assert.rejects(
      client.callTool({
        name: 'read_file_text',
        arguments: { fileId: legacy.id },
      }),
      { code: 403 },
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT doc_space_idntfr FROM doc_space_acs_authrt WHERE acnt_idntfr=$1',
          [viewer.id],
        )
      ).rows,
      [{ doc_space_idntfr: 2 }],
    );
    assert.equal((await web(owner,'admin/accounts/'+viewer.id,
      {status:'active',role:'editor',access:true})).status,409);
    await joinTeam((path,data)=>web(owner,path,data),(path,data)=>web(viewer,path,data),viewer.id);
    assert.equal(
      (
        await web(owner, 'admin/accounts/' + viewer.id, {
          status: 'active',
          role: 'editor',
          access: true,
          drivePermissions:[{storageId:1,read:true,create:true,update:true,delete:true}],
        })
      ).status,
      204,
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT doc_space_idntfr,team_role_cd,default_yn FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 ORDER BY doc_space_idntfr',
          [viewer.id],
        )
      ).rows,
      [
        { doc_space_idntfr: 1, team_role_cd: 'editor', default_yn: true },
        { doc_space_idntfr: 2, team_role_cd: 'admin', default_yn: false },
      ],
    );
    assert.equal(
      (await web(viewer, 'teams/active', { spaceId: 999 })).status,
      403,
    );
    assert.equal((await web(viewer, 'files/' + other.id)).status, 404);
    assert.equal((await web(viewer, 'folder?id=' + otherRoot)).status, 404);

    const staleTab = await context.newPage();
    await staleTab.goto(origin);
    await staleTab
      .locator('#desktop-sidebar')
      .getByRole('combobox', { name: '팀 선택' })
      .waitFor();
    await page.goto(origin);
    const teamPicker = page
      .locator('#desktop-sidebar')
      .getByRole('combobox', { name: '팀 선택' });
    await teamPicker.selectOption('2');
    await page.locator('#desktop-sidebar')
      .getByRole('button', { name: '다른 팀 OCI', exact: true })
      .click();
    await page
      .getByRole('heading', { name: '다른 팀 루트', exact: true })
      .waitFor();
    const staleResponse = staleTab.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/keywords',
    );
    await staleTab
      .locator('#desktop-sidebar')
      .getByRole('button', { name: '키워드 검색' })
      .click();
    assert.equal((await staleResponse).status(), 403);

    // Rows created under an older schema cannot open another team's bucket.
    const mismatchedRoot = randomUUID();
    const mismatchedFile = randomUUID();
    await db.query(
      "INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,storage_id,artcl_nm) VALUES($1,2,1,'잘못 연결된 루트')",
      [mismatchedRoot],
    );
    await db.query(
      "INSERT INTO doc_artcl(artcl_idntfr,doc_space_idntfr,storage_id,up_artcl_idntfr,artcl_nm,s3_objt_key) VALUES($1,2,1,$2,'가려야 할 자료.md',$3)",
      [mismatchedFile, mismatchedRoot, randomUUID()],
    );
    assert.equal(
      (await web(viewer, 'folder?id=' + mismatchedRoot)).status,
      404,
    );
    assert.equal((await web(viewer, 'files/' + mismatchedFile)).status, 404);
    assert.equal(
      (await web(viewer, 'question-status?file=' + mismatchedFile)).status,
      404,
    );
    assert.equal(
      (await web(viewer, 'files/' + mismatchedFile + '/text')).status,
      404,
    );
    assert.equal(
      (
        await web(viewer, 'folders', {
          name: '허용되지 않는 대상',
          parent: mismatchedRoot,
        })
      ).status,
      404,
    );
    assert.equal(
      (await (await web(viewer, 'folder')).json()).current.id,
      otherRoot,
    );

    const me = await (await web(viewer, 'me')).json();
    assert.equal(me.space_id, 2);
    assert.equal(me.role, 'admin');
    assert.equal(me.service_role, 'editor');
    assert.equal((await web(viewer, 'admin/storage')).status, 403);
    assert.equal((await web(viewer, 'files/' + legacy.id)).status, 404);
    assert.equal(
      (await web(viewer, 'files/' + legacy.id + '/preview')).status,
      404,
    );
    assert.equal((await web(viewer, versionPath)).status, 404);
    assert.equal((await web(viewer, 'folder?id=' + root)).status, 404);
    assert.equal(
      await (await web(viewer, 'files/' + other.id)).text(),
      other.text,
    );
    const results = await (
      await web(viewer, 'search?q=' + encodeURIComponent('자료'))
    ).json();
    assert.deepEqual(
      results.map((item: { id: string }) => item.id),
      [other.id],
    );

    const issued = await web(viewer, 'mcp-tokens', {
      name: '다른 팀 연결',
      spaceId: 2,
    });
    assert.equal(issued.status, 201);
    const { token: otherToken } = await issued.json();
    const otherMcp = new Client({
      name: 'other-team-token-fixture',
      version: '1',
    });
    closeMcp = async () => {
      await otherMcp.close();
      await client.close();
    };
    await otherMcp.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + otherToken } },
      }),
    );
    const otherText = await otherMcp.callTool({
      name: 'read_file_text',
      arguments: { fileId: other.id },
    });
    assert.equal(
      (otherText.structuredContent?.segments as { text: string }[])[0].text,
      other.text,
    );
    const denied = await otherMcp.callTool({
      name: 'get_file_metadata',
      arguments: { fileId: legacy.id },
    });
    assert.equal(denied.isError, true);
    assert.equal(JSON.stringify(denied).includes(legacy.name), false);
    const legacyMeta = await client.callTool({
      name: 'get_file_metadata',
      arguments: { fileId: legacy.id },
    });
    assert.equal(legacyMeta.isError ?? false, false);
    const legacyDenied = await client.callTool({
      name: 'read_file_text',
      arguments: { fileId: other.id },
    });
    assert.equal(legacyDenied.isError, true);
    assert.equal(JSON.stringify(legacyDenied).includes(other.text), false);

    await db.query(
      "UPDATE doc_space_acs_authrt SET team_role_cd='viewer' WHERE acnt_idntfr=$1 AND doc_space_idntfr=2",
      [viewer.id],
    );
    assert.equal(
      (await web(viewer, 'folders', { name: '권한이 없어진 쓰기' })).status,
      403,
    );

    await db.query(
      'DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=2',
      [viewer.id],
    );
    assert.equal((await web(viewer, 'files/' + other.id)).status, 403);
    assert.equal((await web(viewer, 'storage-roots')).status, 403);
    assert.equal((await (await web(viewer, 'me')).json()).space_id, null);
    await assert.rejects(
      otherMcp.callTool({
        name: 'read_file_text',
        arguments: { fileId: other.id },
      }),
      { code: 403 },
    );
    const unchanged = await client.callTool({
      name: 'get_file_metadata',
      arguments: { fileId: legacy.id },
    });
    assert.equal(unchanged.isError ?? false, false);
    assert.equal(
      (await web(viewer, 'teams/active', { spaceId: 1 })).status,
      204,
    );
    assert.equal(
      await (await web(viewer, 'files/' + legacy.id)).text(),
      legacy.old,
    );
  },
);
