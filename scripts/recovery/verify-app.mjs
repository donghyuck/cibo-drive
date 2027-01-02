import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {readFileSync} from 'node:fs';
import {proxyRust, port} from '../native/gateway.mjs';
import {digest} from './state.mjs';

export function verifyApp(db, base, manifest) {
  const tree = readFileSync(new URL('../../apps/rust-api/src/platform/sql/tree.sql', import.meta.url),'utf8');
  return checkRestored(db, manifest, tree, user => [user.doc_space_idntfr,user.acnt_idntfr,true],
    port, app => app.use(proxyRust(base)));
}

export async function checkRestored(db, manifest, tree, params, listenPort, mount) {
  const app = express(),
    server = app.listen(listenPort, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser, client;
  try {
    mount(app, origin);
    app.use(
      express.static(
        fileURLToPath(new URL('../../apps/web/out/', import.meta.url)),
      ),
    );
    const {
      rows: [user],
    } = await db.query(
      "SELECT a.acnt_idntfr,m.doc_space_idntfr,m.trash_purge_yn,m.team_role_cd FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr) WHERE acnt_stts_cd='active' AND m.default_yn ORDER BY a.acnt_idntfr LIMIT 1",
    );
    assert.ok(
      user,
      'An active restored principal with space access is required',
    );
    // A fresh session in the disposable copy exercises the restored principal's
    // actual rights without enrolling another OAuth origin or copying a live cookie.
    const session = randomBytes(32).toString('hex');
    await db.query(
      "INSERT INTO lgn_ssn VALUES ($1,$2,now()+interval '10 minutes')",
      [createHash('sha256').update(session).digest('hex'), user.acnt_idntfr],
    );
    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage({ locale: 'ko-KR' });
    await page.context().addCookies([
      {
        name: 'cibo_session',
        value: session,
        domain: '127.0.0.1',
        path: '/api',
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    await page.route('https://accounts.google.com/**', (r) => r.abort());
    await page.goto(origin);
    const btn = (name) => page.getByRole('button', { name, exact: true });
    await page.locator('#desktop-sidebar summary[aria-label="계정 메뉴"]').click();
    await btn('설정').click();
    await page.getByRole('navigation', { name: '설정 메뉴' }).getByRole('button', { name: 'AI Agent 연결' }).click();
    await page.getByText('수동 토큰으로 연결', { exact: true }).click();
    await page.getByLabel('연결 이름').fill('복원 연습');
    await btn('읽기 전용 토큰 발급').click();
    const token = await page.getByLabel(/발급된 토큰/).inputValue();
    client = new Client({ name: 'restore-rehearsal', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    );
    const read = async (name, args) => {
      const r = await client.callTool({ name, arguments: args });
      assert.ok(!r.isError);
      return JSON.parse(r.content[0].text);
    };
    const files = (
      await db.query(
        tree +
          ' SELECT artcl_idntfr id,artcl_nm name,path,ids FROM tree WHERE s3_objt_key IS NOT NULL',
        params(user),
      )
    ).rows;
    assert.ok(files.length, 'At least one accessible document is required');
    let segments = 0,
      readable = 0;
    for (const file of files) {
      const expected = manifest.files.find((f) => f.id === file.id);
      assert.ok(expected);
      const meta = await read('get_file_metadata', { fileId: file.id });
      assert.equal(meta.name, file.name);
      assert.deepEqual(meta.path, file.path);
      assert.equal(new URL(meta.downloadUrl).origin, origin);
      const response = await fetch(meta.downloadUrl, {
        headers: { Cookie: 'cibo_session=' + session },
        redirect: 'error',
      });
      assert.equal(response.status, 200);
      const disposition = response.headers.get('content-disposition') ?? '';
      assert.match(disposition, /^attachment(?:;|$)/i);
      const encodedName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      const quotedName = /filename="((?:\\.|[^"])*)"/i.exec(disposition)?.[1];
      const tokenName = /filename=([^";\s]+)/i.exec(disposition)?.[1];
      const downloadName = encodedName
        ? decodeURIComponent(encodedName)
        : (quotedName?.replace(/\\(.)/g, '$1') ?? tokenName);
      assert.equal(downloadName?.normalize(), file.name.normalize());
      assert.deepEqual(await digest(response.body), {
        size: expected.size, sha256: expected.sha256,
      });

      const {
        rows: [source],
      } = await db.query(
        'SELECT prcs_stts_cd status,src_sctn_list chunks FROM doc_artcl_txt WHERE artcl_idntfr=$1',
        [file.id],
      );
      const collected = [];
      let offset = 0;
      do {
        const result = await read('read_file_text', {
          fileId: file.id,
          offset,
          limit: 10,
        });
        assert.equal(result.status, source?.status ?? 'unsupported');
        assert.equal(result.fileId, file.id);
        assert.equal(result.offset, offset);
        collected.push(...result.segments);
        assert.ok(result.nextOffset === null || result.nextOffset > offset);
        offset = result.nextOffset;
      } while (offset !== null);
      assert.deepEqual(collected, source?.chunks ?? []);
      if (collected.length) {
        readable++;
        segments += collected.length;
      }
    }
    assert.ok(readable, 'No extracted text verified');
    assert.equal(
      (await fetch(origin + '/api/files/' + files[0].id)).status,
      401,
    );
    // Prove enforcement, then return the copy to its original ACL.
    await db.query(
      'DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND doc_space_idntfr=$2',
      [user.acnt_idntfr, user.doc_space_idntfr],
    );
    try {
      assert.equal(
        (await page.request.get(origin + '/api/files/' + files[0].id)).status(),
        403,
      );
      await assert.rejects(
        client.callTool({
          name: 'read_file_text',
          arguments: { fileId: files[0].id },
        }),
        { code: 403 },
      );
    } finally {
      await db.query(
        'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,trash_purge_yn,team_role_cd) VALUES($1,$2,$3,$4)',
        [user.acnt_idntfr, user.doc_space_idntfr, user.trash_purge_yn, user.team_role_cd],
      );
    }
    assert.equal(
      (await read('get_file_metadata', { fileId: files[0].id })).fileId,
      files[0].id,
    );
    let restoredVersion;
    const target = process.env.CIBO_REHEARSAL_VERSION_FILE;
    if (target) {
      const revision = Number(process.env.CIBO_REHEARSAL_SOURCE_REVISION);
      const expected = manifest.versions?.find(
        (v) => v.id === target && v.revision === revision,
      );
      assert.ok(expected, 'Requested historical version missing from backup');
      // The named historical fixture can now be in the trash. Restore its
      // own group in the disposable database using the editor's normal API.
      const { rows: [entry] } = await db.query(
        'SELECT del_grp_idntfr AS batch FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2',
        [target, user.doc_space_idntfr],
      );
      if (entry?.batch) {
        const restored = await page.request.post(origin + '/api/entries/' + entry.batch + '/restore',
          { headers: { Origin: origin }, data: {} });
        assert.equal(restored.status(), 204);
      }
      const { currentRevision } = await read('list_file_versions', {
        fileId: target,
      });
      const url = origin + '/api/files/' + target;
      const response = await page.request.post(url + '/versions/restore', {
        headers: { Origin: origin },
        data: { sourceRevision: revision, expectedRevision: currentRevision },
      });
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.id, target);
      assert.equal(result.revision, currentRevision + 1);
      assert.equal(result.sha256, expected.sha256);
      const download = await page.request.get(url);
      assert.equal(download.status(), 200);
      const bytes = await download.body();
      assert.equal(bytes.length, expected.size);
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        expected.sha256,
      );
      assert.equal(
        (await read('list_file_versions', { fileId: target })).currentRevision,
        result.revision,
      );
      restoredVersion = {
        source: revision,
        current: result.revision,
        bytes: bytes.length,
        sha256: expected.sha256,
      };
    }
    return {
      restoredVersion,
      revokedWebAndMcp: 403,
      webDownloads: files.length,
      mcpFiles: files.length,
      mcpReadableFiles: readable,
      mcpSourceSegments: segments,
      anonymousDownload: 401,
    };
  } finally {
    await client?.close();
    await browser?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
