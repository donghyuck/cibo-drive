import { sealSecret } from '../../../scripts/recovery/storage.mjs';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test(
  'Repository import: scoped SVN navigation, selection, GitLab bytes and collision handling',
  { timeout: 60000 },
  async (t) => {
    const connectionString = process.env.DATABASE_URL!;
    for (const value of [connectionString, process.env.S3_ENDPOINT!])
      assert.ok(['localhost', '127.0.0.1'].includes(new URL(value).hostname));
    const schema = 'gitlab_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString,
      options: '-c search_path=' + schema,
    });
    t.after(async () => {
      for (const { key } of (
        await db.query(
          'SELECT s3_objt_key AS key FROM doc_artcl WHERE s3_objt_key IS NOT NULL',
        )
      ).rows)
        await storage.s3.send(
          new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
        );
      storage.closeStorage();
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(db);
    await migrate(db);
    const env = {
      ...process.env,
      CIBO_STORAGE_BINDING_MODE: 'managed',
      CIBO_STORAGE_MASTER_KEY: 'c'.repeat(64),
      CIBO_GITLAB_ORIGINS: 'https://gitlab.example.test',
      CIBO_GOOGLE_DRIVE_CLIENT_SECRET: 'fixture-secret',
    };
    const storage = objectStorage(process.env, db);

    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

    const host = 'https://gitlab.example.test';
    const project = {
      id: 32,
      path_with_namespace: 'team/goe',
      default_branch: 'main',
    };
    const token = 'synthetic-' + randomUUID();

    const bytes = Buffer.alloc(17*1024*1024+5,0xba);
    const version = createHash('sha1')
      .update('blob '+bytes.length+'\0')
      .update(bytes)
      .digest('hex');
    const raw = Buffer.alloc(65*1024*1024+3,0xdc);
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        serverEnv: env,
        clientId: 'test',
        masterSubject: 'owner',
        verify: async (subject) => ({
          subject,
          email: subject + '@example.test',
        }),
        personalSvnSource: (_base, dir) => ({
          async list(_h, _s, _p, options) {
            assert.equal(options?.shallow, true);
            return dir
              ? [
                  {
                    path: '제안서.hwp',
                    folder: false,
                    size: raw.length,
                    etag: 'v1',
                  },
                ]
              : [
                  { path: '하위', folder: true, size: 0, etag: '' },
                  { path: '표지.txt', folder: false, size: 3, etag: 'v2' },
                ];
          },
          async read(item) {
            return item.path === '표지.txt' ? Buffer.from('abc') : raw;
          },
        }),
        gitlabRead: async (url, secret, binary) => {
          assert.equal(url.origin, host);
          assert.equal(secret, token);
          const endpoint = url.pathname.slice('/api/v4/'.length);
          if (endpoint === 'user')
            return { body: { id: 77, username: 'tester' } };
          if (endpoint === 'personal_access_tokens/self')
            return { body: { scopes: ['read_api'] } };
          if (endpoint === 'projects/32') return { body: project };
          if (endpoint === 'projects/32/repository/tree')
            return {
              body: [
                {
                  id: version,
                  type: 'blob',
                  name: 'report.bin',
                  path: 'report.bin',
                },
              ],
            };
          assert.equal(endpoint, 'projects/32/repository/files/report.bin/raw');
          assert.equal(binary, true);
          return { body: new Response(new Uint8Array(bytes)) };
        },
      }),
    );
    app.use(express.static('apps/web/out'));
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(() => browser.close());
    const owner = await browser.newContext({locale:'ko-KR'}),
      other = await browser.newContext({locale:'ko-KR'});
    const headers = { Origin: origin };
    for (const [context, subject] of [
      [owner, 'owner'],
      [other, 'other'],
    ] as const) {
      assert.equal(
        (
          await context.request.post(origin + '/api/login', {
            headers,
            data: { credential: subject },
          })
        ).status(),
        204,
      );
    }
    await db.query(
      "UPDATE user_acnt SET acnt_stts_cd='active' WHERE oidc_subject='other'",
    );
    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'admin' FROM user_acnt WHERE oidc_subject='owner' ON CONFLICT DO NOTHING",
    );

    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,'editor' FROM user_acnt WHERE oidc_subject='other' ON CONFLICT DO NOTHING",
    );
    for (const c of [owner, other])
      await c.request.post(origin + '/api/teams/active', {
        headers,
        data: { spaceId: 1 },
      });
    const url = origin + '/api/gitlab';
    const send = (route: string, data: object) =>
      owner.request.post(url + route, { data, headers });
    const account = (
      await (await send('/connections', { origin: host, token })).json()
    ).id;
    const binding = (
      await (
        await send('/projects', { connectionId: account, projectId: 32 })
      ).json()
    ).id;
    const actor = (
      await db.query(
        "SELECT acnt_idntfr id FROM user_acnt WHERE oidc_subject='owner'",
      )
    ).rows[0].id;
    const svn = randomUUID(),
      address = 'https://svn.example.test/project';
    const sealed = sealSecret(
      env,
      JSON.stringify(['personal-svn', actor, svn, address, 'test']),
      'test',
    );
    await db.query(
      'INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)',
      [svn, actor, address, 'test', sealed],
    );
    let parent = (
      await db.query(
        'select artcl_idntfr id from doc_artcl where up_artcl_idntfr is null order by storage_id limit 1',
      )
    ).rows[0].id;
    for (const name of ['영업지원', '제안서']) {
      const created = await owner.request.post(origin + '/api/folders', {
        headers,
        data: { parent, name },
      });
      assert.equal(created.status(), 201);
      parent = (await created.json()).id;
    }
    const endpoint = origin + '/api/repository-import/file';
    const data = {
      provider: 'gitlab',
      id: binding,
      parent,
      path: 'report.bin',
      size: null,
      version,
    };
    assert.equal(
      (await other.request.post(endpoint, { headers, data })).status(),
      404,
    );
    assert.equal(
      (
        await owner.request.post(endpoint, {
          headers,
          data: { ...data, version: '0'.repeat(40) },
        })
      ).status(),
      409,
    );
    assert.equal(
      (
        await owner.request.post(endpoint, {
          headers,
          data: { ...data, path: '../report.bin' },
        })
      ).status(),
      400,
    );
    const page = await owner.newPage();
    page.setDefaultTimeout(6000);
    await page.route('https://**', (r) => r.abort());
    const btn = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const shot = async (name: string) => {
      if (process.env.IMPORT_SHOTS)
        await page.screenshot({
          path: process.env.IMPORT_SHOTS + '/' + name + '.png',
        });
    };
    try {
      await page.goto(origin);
      await page.locator('.drive-overview-open').first().click();
      for (const name of ['영업지원', '제안서']) {
        await page
          .getByRole('button', { name: new RegExp('^' + name + ' ') })
          .filter({ hasText: name })
          .first()
          .click();
      }
      const open = async () => {
        await page.locator('.td-create summary').click();
        await btn('파일 가져오기').click();
      };
      await btn('추가 작업').click();
      await btn('SVN 동기화 폴더 연결').click();
      await page.getByRole('dialog',{name:'SVN 동기화 폴더 연결'}).waitFor();
      await page.keyboard.press('Escape');
      await open();
      assert.ok(await page.locator('.repo-files').evaluate(el=>el.clientWidth>1000));
      assert.equal(await page.locator('.repo-files .svn-direction-rights').count(),0);
      await page.getByLabel('표지.txt 선택', { exact: true }).check();
      await btn('하위').click();
      const search=page.locator('.repo-files input[type=search]');
      await search.fill('없음');
      await page.getByText('일치하는 파일이 없습니다.').waitFor();
      await search.fill('제안서');
      await page.getByLabel('하위/제안서.hwp 선택', { exact: true }).check();
      await shot('files');
      await page.setViewportSize({ width: 390, height: 810 });
      await shot('mobile');
      assert.ok(
        await page
          .locator('.repo-files')
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.setViewportSize({ width: 1280, height: 720 });
      await btn('선택한 파일 2개 확인').click();
      await shot('confirm');
      await btn('선택한 파일 2개 가져오기').click();
      await page.locator('.repo-files').waitFor({ state: 'hidden' });
      await open();
      await btn('GitLab').click();
      await page.getByLabel('report.bin 선택', { exact: true }).check();
      await btn('선택한 파일 1개 확인').click();
      await btn('선택한 파일 1개 가져오기').click();
      await page.locator('.repo-files').waitFor({ state: 'hidden' });
      assert.equal(
        (await owner.request.post(endpoint, { headers, data })).status(),
        409,
      );
      const files = await db.query(
        'select artcl_nm as name,s3_objt_key as key from doc_artcl where up_artcl_idntfr=$1 and s3_objt_key is not null',
        [parent],
      );
      assert.equal(files.rowCount, 3);
      for (const f of files.rows) {
        const response = await storage.s3.send(
          new GetObjectCommand({ Bucket: storage.bucket, Key: f.key }),
        );
        assert.deepEqual(
          Buffer.from(await response.Body!.transformToByteArray()),
          f.name === 'report.bin'
            ? bytes
            : f.name === '표지.txt'
              ? Buffer.from('abc')
              : raw,
        );
      }
      assert.equal(
        (await db.query('SELECT * FROM svn_folder_policy')).rowCount,
        0,
      );
    } catch (e) {
      await shot('failure');
      throw e;
    }
  },
);
