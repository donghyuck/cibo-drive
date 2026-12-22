import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import {
  credentialContext,
  openSecret,
  storageTarget,
} from '../../../scripts/recovery/storage.mjs';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test(
  'team administrators manage only their team’s storage and verified credentials',
  { timeout: 90000 },
  async (t) => {
    const base = process.env;
    for (const address of [base.DATABASE_URL!, base.S3_ENDPOINT!])
      assert.ok(['127.0.0.1', 'localhost'].includes(new URL(address).hostname));
    const run = randomUUID().replaceAll('-', '').slice(0, 12);
    const schema = 'team_storage_' + run;
    const admin = new pg.Pool({ connectionString: base.DATABASE_URL });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString: base.DATABASE_URL,
      options: '-c search_path=' + schema,
    });
    let closeBrowser: (() => Promise<void>) | undefined;
    let closeServer: (() => Promise<void>) | undefined;
    t.after(async () => {
      await closeBrowser?.();
      await closeServer?.();
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(db);
    await db.query(
      "INSERT INTO doc_space(doc_space_idntfr,doc_space_nm) VALUES(2,'B팀')",
    );

    async function assign(
      subject: string,
      serviceRole: string,
      teams: [number, string][],
    ) {
      const {
        rows: [{ id }],
      } = await db.query(
        `INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd)
       VALUES('https://accounts.google.com',$1,$2,'active',$3) RETURNING acnt_idntfr AS id`,
        [subject, subject + '@example.test', serviceRole],
      );
      for (const [index, [space, role]] of teams.entries())
        await db.query(
          'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd,default_yn) VALUES($1,$2,$3,$4)',
          [id, space, role, index === 0],
        );
      return id as string;
    }
    await assign('operator', 'admin', [[1, 'admin']]);
    const teamAdminId = await assign('team-a-admin', 'viewer', [
      [1, 'admin'],
      [2, 'viewer'],
    ]);
    await assign('team-b-admin', 'viewer', [[2, 'admin']]);
    await assign('team-editor', 'editor', [[1, 'editor']]);

    const legacyBucket = 'team-legacy-' + run;
    const stagedNaverBucket = 'staged-naver-' + run;
    const bucketA = 'team-a-' + run;
    const bucketB = 'team-b-' + run;
    const fixtureBuckets = [legacyBucket, stagedNaverBucket, bucketA, bucketB];
    const env = {
      ...base,
      S3_BUCKET: legacyBucket,
      CIBO_STORAGE_MASTER_KEY: randomBytes(32).toString('hex'),
    };
    const keys = {
      accessKeyId: base.S3_ACCESS_KEY_ID!,
      secretAccessKey: base.S3_SECRET_ACCESS_KEY!,
    };
    const rotated = {
      accessKeyId: 'fixture-rotated-id',
      secretAccessKey: 'fixture-rotated-key',
    };
    const providerCalls: string[] = [];
    const makeTarget: typeof storageTarget = (coords, credentials) => {
      providerCalls.push(coords.bucket);
      // Both test key pairs use the local fixture account; reject all other keys at its S3 endpoint.
      const verifiedFixtureKey =
        credentials.accessKeyId === rotated.accessKeyId &&
        credentials.secretAccessKey === rotated.secretAccessKey;
      return storageTarget(
        { ...coords, endpoint: base.S3_ENDPOINT! },
        verifiedFixtureKey ? keys : credentials,
      );
    };
    const storage = objectStorage(env, db, makeTarget);
    for (const Bucket of fixtureBuckets)
      await storage.s3.send(new CreateBucketCommand({ Bucket }));
    t.after(async () => {
      try {
        for (const Bucket of fixtureBuckets) {
          const { Contents } = await storage.s3.send(
            new ListObjectsV2Command({ Bucket }),
          );
          for (const object of Contents ?? [])
            await storage.s3.send(
              new DeleteObjectCommand({ Bucket, Key: object.Key }),
            );
          await storage.s3.send(new DeleteBucketCommand({ Bucket }));
        }
      } finally {
        storage.closeStorage();
      }
    });

    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closeServer = () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        clientId: 'fixture',
        masterSubject: 'operator',
        serverEnv: env,
        makeStorageTarget: makeTarget,
        verify: async (subject) => ({
          subject,
          email: subject + '@example.test',
        }),
      }),
    );
    app.use(express.static('apps/web/out'));

    const browser = await chromium.launch({ channel: 'chrome' });
    closeBrowser = () => browser.close();
    async function signIn(subject: string) {
      const context = await browser.newContext({locale:'ko-KR'});
      assert.equal(
        (
          await context.request.post(origin + '/api/login', {
            headers: { Origin: origin },
            data: { credential: subject },
          })
        ).status(),
        204,
      );
      return context;
    }
    const a = await signIn('team-a-admin');
    const b = await signIn('team-b-admin');
    const operator = await signIn('operator');
    const editor = await signIn('team-editor');
    const api = (context: typeof a, path: string, data?: object) => {
      const options = { headers: { Origin: origin } };
      return data === undefined
        ? context.request.get(origin + '/api/' + path, options)
        : context.request.post(origin + '/api/' + path, { ...options, data });
    };
    const route = 'team/storage';
    const row = async (id: number) =>
      (await db.query('SELECT * FROM object_storage WHERE storage_id=$1', [id]))
        .rows[0];

    assert.equal((await api(a, 'admin/storage')).status(), 403);
    assert.equal((await api(editor, route)).status(), 403);
    assert.equal((await api(editor, route, {})).status(), 403);
    assert.equal(
      (await api(a, route + '/1/import-environment', {})).status(),
      403,
    );

    const coordinates = {
      provider: 'oci',
      region: 'ap-seoul-1',
      namespace: 'testnamespace',
    };
    const stagedNaver = await api(operator, 'admin/storage', {
      ...keys,
      provider: 'naver',
      region: 'kr-standard',
      displayName: '운영자 연결',
      bucket: stagedNaverBucket,
    });
    assert.equal(stagedNaver.status(), 201, await stagedNaver.text());
    const { id: naverId } = await stagedNaver.json();
    assert.equal(
      (await api(operator, 'admin/storage/' + naverId + '/test', {})).status(),
      200,
    );
    assert.deepEqual(await (await api(a, route)).json(), []);
    const legacyBefore = await row(1);
    assert.equal((await api(a, route + '/1/credentials', rotated)).status(), 404);
    assert.equal(
      (await api(a, route + '/1/write-state', { paused: false })).status(),
      404,
    );
    assert.deepEqual(await row(1), legacyBefore);
    assert.equal((await api(a, route + '/' + naverId + '/activate', {})).status(), 404);
    assert.equal((await row(naverId)).connection_state, 'verified');

    const invalidRegistration = await api(a, route, {
      ...coordinates,
      ...keys,
      secretAccessKey: 'bad-fixture-key',
      displayName: '검증되지 않은 연결',
      bucket: bucketB,
    });
    assert.equal(invalidRegistration.status(), 422);
    assert.deepEqual(await (await api(a, route)).json(), []);
    const registeredB = await api(b, route, {
      ...coordinates,
      ...keys,
      displayName: '팀 원본',
      bucket: bucketB,
      ownerSpaceId: 1,
    });
    assert.equal(registeredB.status(), 201, await registeredB.text());
    const { id: idB } = await registeredB.json();
    assert.equal((await row(idB)).owner_space_idntfr, 2);
    assert.equal((await row(idB)).team_managed, true);
    assert.equal((await api(b, route + '/' + idB + '/test', {})).status(), 200);
    assert.equal(
      (await api(b, route + '/' + idB + '/activate', {})).status(),
      200,
    );

    const page = await a.newPage();
    await page.goto(origin);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    await page
      .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
      .click();
    await button('설정').click();
    await page.getByRole('navigation', { name: '설정 메뉴' })
      .getByRole('button', { name: '저장소', exact: true }).click();
    await page.getByRole('heading', { name: '팀 저장소 연결', exact: true }).waitFor();
    assert.equal(await button('시스템 저장소').count(), 0);
    await button('저장소 추가').click();
    await page.getByLabel('표시 이름').fill('팀 원본');
    await page.getByLabel('OCI 리전').fill(coordinates.region);
    await page.getByLabel('OCI 네임스페이스').fill(coordinates.namespace);
    await page
      .getByLabel('Access Key ID', { exact: true })
      .fill(keys.accessKeyId);
    const secretKey = page.getByLabel('Secret Access Key', { exact: true });
    await secretKey.fill(keys.secretAccessKey);
    const listResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/team/storage/buckets',
    );
    await secretKey.press('Tab');
    assert.equal((await listResponse).status(), 200);
    await page
      .getByRole('combobox', { name: '버킷 목록', exact: true })
      .selectOption(bucketA);
    await button('저장소 등록').click();
    const card = page
      .locator('.storage-entry')
      .filter({
        has: page.getByRole('heading', { name: '팀 원본', exact: true }),
      });
    await card.waitFor();
    const stores = (await (await api(a, route)).json()) as {
      id: number;
      bucket: string;
      ownerSpaceId: number;
    }[];
    assert.equal(
      stores.every((store) => store.ownerSpaceId === 1),
      true,
    );
    assert.equal(
      stores.some((store) => store.id === idB),
      false,
    );
    const idA = stores.find((store) => store.bucket === bucketA)!.id;
    const action = (name: string, data = {}) =>
      api(a, route + '/' + idA + '/' + name, data);
    assert.equal((await action('activate')).status(), 409);
    await card.getByRole('button', { name: '연결 시험', exact: true }).click();
    await card.getByText('시험 통과', { exact: true }).waitFor();
    await card
      .getByRole('button', { name: '루트 활성화', exact: true })
      .click();
    await card.getByText('활성 루트', { exact: true }).waitFor();

    const otherBefore = await row(idB);
    const callCount = providerCalls.length;
    for (const [verb, data] of [
      ['test', {}],
      ['activate', {}],
      ['credentials', rotated],
      ['name', { displayName: '타팀 이름 변경' }],
      ['write-state', { paused: true }],
    ] as const)
      assert.equal(
        (await api(a, route + '/' + idB + '/' + verb, data)).status(),
        404,
      );
    assert.equal(providerCalls.length, callCount);
    assert.deepEqual(await row(idB), otherBefore);
    assert.equal(
      (
        await api(a, route, {
          ...coordinates,
          ...keys,
          displayName: '타팀 버킷 중복',
          bucket: bucketB,
        })
      ).status(),
      409,
    );
    assert.equal(providerCalls.length, callCount);

    const aRoot = (
      await db.query(
        'SELECT artcl_idntfr AS id,doc_space_idntfr FROM doc_artcl WHERE storage_id=$1 AND up_artcl_idntfr IS NULL',
        [idA],
      )
    ).rows[0];
    assert.equal(aRoot.doc_space_idntfr, 1);
    assert.equal(
      (
        await db.query(
          'SELECT doc_space_idntfr FROM doc_artcl WHERE storage_id=$1 AND up_artcl_idntfr IS NULL',
          [idB],
        )
      ).rows[0].doc_space_idntfr,
      2,
    );
    const before = (await row(idA)).sealed_credentials;
    assert.equal(
      (
        await action('credentials', {
          ...keys,
          secretAccessKey: 'bad-fixture-key',
        })
      ).status(),
      422,
    );
    assert.equal((await row(idA)).sealed_credentials, before);
    await card.getByRole('button', { name: '연결 관리', exact: true }).click();
    await card
      .getByRole('button', { name: '인증 키 교체', exact: true })
      .click();
    await card
      .getByLabel('Access Key ID', { exact: true })
      .fill(rotated.accessKeyId);
    await card
      .getByLabel('Secret Access Key', { exact: true })
      .fill(rotated.secretAccessKey);
    await card
      .getByRole('button', { name: '새 키 시험 및 적용', exact: true })
      .click();
    await page
      .getByText('검증한 새 키를 적용했습니다.', { exact: true })
      .waitFor();
    const updated = await row(idA);
    assert.deepEqual(
      openSecret(env, credentialContext(updated), updated.sealed_credentials),
      rotated,
    );
    assert.notEqual(updated.sealed_credentials, before);
    assert.equal(updated.connection_state, 'active');
    const listing = await (await api(a, route)).text();
    for (const secret of [
      keys.secretAccessKey,
      rotated.accessKeyId,
      rotated.secretAccessKey,
      'sealed_credentials',
    ])
      assert.equal(listing.includes(secret), false);

    const upload = await a.request.post(
      origin +
        '/api/files?' +
        new URLSearchParams({ parent: aRoot.id, name: '팀 검증.md' }),
      {
        headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
        data: Buffer.from('새 키로 업로드합니다.'),
      },
    );
    assert.equal(upload.status(), 201, await upload.text());
    const { id: file } = await upload.json();
    assert.equal(
      await (await api(a, 'files/' + file)).text(),
      '새 키로 업로드합니다.',
    );
    assert.equal((await api(b, 'files/' + file)).status(), 404);
    assert.equal((await api(operator, 'admin/storage')).status(), 200);
    assert.equal((await api(a, 'teams/active', { spaceId: 2 })).status(), 204);
    assert.equal((await api(a, route)).status(), 403);
    assert.equal((await api(a, 'teams/active', { spaceId: 1 })).status(), 204);
    await db.query(
      "UPDATE doc_space_acs_authrt SET team_role_cd='viewer' WHERE acnt_idntfr=$1 AND doc_space_idntfr=1",
      [teamAdminId],
    );
    assert.equal((await api(a, route)).status(), 403);
    assert.equal((await action('test')).status(), 403);
  },
);
