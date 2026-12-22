import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { test } from 'node:test';
import pg from 'pg';
import express from 'express';
import { chromium } from 'playwright-core';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from './database.js';
import { createEntry } from './drive-create.js';
import { driveRouter } from './drive.js';
import { extractNext } from './document-text.js';
import { indexNext } from './embeddings.js';
import { objectStorage } from './object-storage.js';

type Comparison = {
  books: Array<{
    fileId: string;
    root: string;
    meetingDate?: string;
    evidence: { text: string; previewUrl: string }[];
  }>;
};

test(
  'filename-free comparison preserves sources across OCI and NAVER roots',
  { timeout: 100000 },
  async (t) => {
    assert.ok(
      [process.env.DATABASE_URL!, process.env.S3_ENDPOINT!].every((value) =>
        ['localhost', '127.0.0.1'].includes(new URL(value).hostname),
      ),
    );
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const schema = 'cross_storage_' + suffix;
    const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      options: '-c search_path=' + schema,
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      S3_BUCKET: 'oci-' + suffix,
      CIBO_STORAGE_2_S3_BUCKET: 'naver-' + suffix,
    };
    for (const key of [
      'ENDPOINT',
      'REGION',
      'ACCESS_KEY_ID',
      'SECRET_ACCESS_KEY',
    ])
      env['CIBO_STORAGE_2_S3_' + key] = env['S3_' + key];
    const storage = objectStorage(env, db);
    t.after(async () => {
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
      for (const Bucket of [env.S3_BUCKET!, env.CIBO_STORAGE_2_S3_BUCKET!]) {
        const list = await storage.s3.send(
          new ListObjectsV2Command({ Bucket }),
        );
        for (const { Key } of list.Contents ?? [])
          await storage.s3.send(new DeleteObjectCommand({ Bucket, Key }));
        await storage.s3.send(new DeleteBucketCommand({ Bucket }));
      }
      storage.closeStorage();
    });
    for (const Bucket of [env.S3_BUCKET!, env.CIBO_STORAGE_2_S3_BUCKET!])
      await storage.s3.send(new CreateBucketCommand({ Bucket }));
    await migrate(db);
    const {
      rows: [legacy],
    } = await db.query(
      'SELECT artcl_idntfr id FROM doc_artcl WHERE up_artcl_idntfr IS NULL',
    );
    await db.query(
      "UPDATE object_storage SET display_name='OCI' WHERE storage_id=1",
    );
    await db.query(
      "INSERT INTO object_storage(display_name,provider,connection_state) VALUES('NAVER 자료','naver','active')",
    );
    const {
      rows: [second],
    } = await db.query(
      "INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm) VALUES(1,2,'NAVER 자료') RETURNING artcl_idntfr id",
    );
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    let embeddingCalls = 0;
    const embeddings = {
      model: 'text-embedding-3-small@1536',
      async embed(input: string[]) {
        embeddingCalls++;
        return input.map(() => Array(1536).fill(0.25));
      },
    };
    let objectRequests = 0;
    const targets = await Promise.all([
      storage.resolveStorage(1),
      storage.resolveStorage(2),
    ]);
    for (const target of targets)
      target.s3.middlewareStack.add(
        (next) => async (args) => {
          objectRequests++;
          return next(args);
        },
        { step: 'initialize', name: 'countObjectRequests' },
      );
    app.use(
      '/api',
      driveRouter({
        ...storage,
        db,
        origin,
        embeddings,
        clientId: 'fixture',
        masterSubject: 'owner',
        verify: async (subject) => ({
          subject,
          email: subject + '@example.com',
        }),
      }),
    );
    app.use(express.static('apps/web/out'));
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    });
    await context.route('https://accounts.google.com/**', (r) => r.abort());
    assert.equal(
      (
        await context.request.post(origin + '/api/login', {
          headers: { Origin: origin },
          data: { credential: 'owner' },
        })
      ).status(),
      204,
    );
    const {
      rows: [{ id: owner }],
    } = await db.query(
      "SELECT acnt_idntfr id FROM user_acnt WHERE oidc_subject='owner'",
    );
    await db.query(
      'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,role_cd FROM user_acnt WHERE acnt_idntfr=$1',
      [owner],
    );
    const a = '검수 기한은 납품 후 10일입니다.';
    const b = '검수 기한을 납품 후 7일로 단축하기로 합의했습니다.';
    async function document(
      parent: string,
      name: string,
      type: string,
      project: string,
      text: string,
    ) {
      const file = await createEntry(
        { ...storage, db },
        { id: owner, space_id: 1 },
        parent,
        name,
        Buffer.from(text),
      );
      await db.query(
        'UPDATE doc_artcl SET manual_doc_type=$2,project_nm=$3 WHERE artcl_idntfr=$1',
        [file.id, type, project],
      );
      return file.id as string;
    }
    const proposal = await document(
      legacy.id,
      'requirements-17.md',
      'proposal',
      '아틀라스',
      '# 아틀라스\n\n' +
        a +
        '\n\n' +
        Array.from(
          { length: 24 },
          (_, i) =>
            '검수 절차 점검 항목 ' + (i + 1) + '의 상세 보고를 제출합니다.',
        ).join('\n\n'),
    );
    const meeting = await document(
      second.id,
      'record-08.md',
      'meeting',
      '아틀라스',
      '# 아틀라스\n회의일: 2026-11-27\n\n' + b,
    );
    await db.query(
      'UPDATE doc_artcl SET project_nm=NULL WHERE artcl_idntfr=$1',
      [meeting],
    );
    const old = await document(
      second.id,
      'record-03.md',
      'meeting',
      '아틀라스',
      '# 아틀라스\n회의일: 2026-11-17\n\n검수 기한은 납품 후 12일입니다.',
    );
    const unrelated = await document(
      second.id,
      'record-other.md',
      'meeting',
      '헤르메스',
      '# 헤르메스\n회의일: 2026-12-01\n\n검수 기한을 납품 후 3일로 확정합니다.',
    );
    while (
      await extractNext(db, async (key, id, tx) => {
        const { s3, bucket } = await storage.resolveStorage(id, tx);
        return (
          await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        ).Body as Readable;
      })
    ) {}
    while (await indexNext(db, embeddings)) {}
    const question =
      '아틀라스 사업의 검수 기한은 제안요청서와 최근 회의록에서 어떻게 다른가요?';
    const credential = await context.request.post(origin + '/api/mcp-tokens', {
      headers: { Origin: origin },
      data: { name: 'Cross-storage acceptance' },
    });
    const client = new Client({
      name: 'cross-storage-acceptance',
      version: '1',
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
        requestInit: {
          headers: {
            Authorization: 'Bearer ' + (await credential.json()).token,
          },
        },
      }),
    );
    t.after(() => client.close());
    const beforeSearch = objectRequests;
    const page = await context.newPage();
    await page.goto(origin);
    const rail=page.locator('#desktop-sidebar');
    const primary=rail.getByRole('navigation',{name:'워크스페이스',exact:true});
    await primary.getByRole('button',{name:'키워드 검색',exact:true}).waitFor({state:'visible'});
    assert.equal(await primary.getByRole('button',{name:'지식 검색',exact:true}).count(),0);
    await rail.getByRole('button',{name:'사이드바 접기',exact:true}).click();
    await rail.locator('.secondary-search-tools summary').click();
    assert.ok(await rail.getByRole('button',{name:'지식 검색',exact:true}).isVisible());
    await rail.locator('.secondary-search-tools summary').click();
    await rail.getByRole('button',{name:'사이드바 펼치기',exact:true}).click();
    const viewport=page.viewportSize()??{width:1280,height:720};
    await page.setViewportSize({width:390,height:820});
    await page.getByRole('button',{name:'메뉴 열기',exact:true}).click();
    const drawer=page.locator('#mobile-sidebar');
    assert.ok(await drawer.getByRole('button',{name:'키워드 검색',exact:true}).isVisible());
    await drawer.locator('.secondary-search-tools summary').click();
    await drawer.getByRole('button',{name:'지식 검색',exact:true}).click();
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: '문서 비교' }).click();

    const checkResult = (data: Comparison) => {
      assert.deepEqual(
        new Set(data.books.slice(0, 2).map((x) => x.fileId)),
        new Set([proposal, meeting]),
      );
      assert.ok(!data.books.some((x) => x.fileId === unrelated));
      const docs = [
        data.books.find((x) => x.fileId === proposal)!,
        data.books.find((x) => x.fileId === meeting)!,
      ];
      assert.equal(docs[0].root, 'OCI');
      assert.equal(docs[1].root, 'NAVER 자료');
      assert.equal(docs[1].meetingDate, '2026-11-27');
      const pair = docs.map((doc, i) =>
        doc.evidence.find((hit) => hit.text.includes([a, b][i])),
      );
      assert.ok(pair.every(Boolean), JSON.stringify(data.books));
      return pair as Array<{ text: string; previewUrl: string }>;
    };
    const stats = (times: number[]) => {
      const sorted = [...times].sort((a, b) => a - b);
      const percentile = (p: number) =>
        Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 10) / 10;
      return {
        n: times.length,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        samplesMs: times,
      };
    };
    const previousCache = process.env.CIBO_COMPARE_CACHE;
    t.after(() => {
      if (previousCache === undefined) delete process.env.CIBO_COMPARE_CACHE;
      else process.env.CIBO_COMPARE_CACHE = previousCache;
    });
    let sourcePair: ReturnType<typeof checkResult> = [];
    for (const mode of ['uncached', 'cached']) {
      process.env.CIBO_COMPARE_CACHE = mode === 'cached' ? 'true' : 'false';
      const mcpTimes: number[] = [],
        webTimes: number[] = [];
      for (
        let i = 0;
        i < (process.env.CIBO_COMPARE_TIMING === 'true' ? 12 : 2);
        i++
      ) {
        const calls = embeddingCalls;
        const start = performance.now();
        const response = await client.callTool({
          name: 'compare_documents',
          arguments: { question, responseMode: 'compact', limit: 2 },
        });
        const elapsed = performance.now() - start;
        assert.ok(!response.isError, JSON.stringify(response.content));
        sourcePair = checkResult(response.structuredContent as Comparison);
        const fallback = JSON.stringify(response.content);
        for (const source of sourcePair)
          assert.ok(fallback.includes(source.previewUrl));
        assert.equal(
          embeddingCalls - calls,
          mode === 'cached' && i > 0 ? 0 : 1,
        );
        mcpTimes.push(elapsed);

        const input = page.getByLabel('내 문서에 질문하기');
        await input.fill(question);
        const webResponse = page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname === '/api/search/passages',
        );
        const submitted = performance.now();
        await input.press('Enter');
        const turn = page.locator('.evidence-turn').last();
        const first = turn.locator('a[href*="file=' + proposal + '"]').first();
        const secondLink = turn
          .locator('a[href*="file=' + meeting + '"]')
          .first();
        await Promise.all([first.waitFor(), secondLink.waitFor()]);
        webTimes.push(performance.now() - submitted);
        const renderedSources = checkResult(await (await webResponse).json());
        for (const source of renderedSources)
          assert.ok(
            await turn
              .locator('a[href="' + source.previewUrl + '"]')
              .isVisible(),
          );

        assert.match(await turn.innerText(), /납품 후 10일/);
        assert.match(await turn.innerText(), /납품 후 7일/);
        if (i === 0 && mode === 'uncached') {
          assert.match(
            await first.evaluate(
              (link) => link.closest('li')?.textContent ?? '',
            ),
            /OCI/,
          );
          assert.match(
            await secondLink.evaluate(
              (link) => link.closest('li')?.textContent ?? '',
            ),
            /NAVER 자료/,
          );
        }
      }
      t.diagnostic(
        JSON.stringify({
          mode,
          mcp: stats(mcpTimes),
          web: stats(webTimes),
          objectRequests: objectRequests - beforeSearch,
        }),
      );
    }
    assert.equal(
      objectRequests,
      beforeSearch,
      'Index search must not fetch/list storage objects',
    );
    // Check the link text against exact source offsets from the same tool response.
    for (const source of sourcePair) {
      const u = new URL(source.previewUrl);
      const id = u.searchParams.get('file')!,
        offset = Number(u.searchParams.get('offset'));
      const data = await client.callTool({
        name: 'read_file_text',
        arguments: {
          fileId: id,
          offset: Number(u.searchParams.get('segment')),
          limit: 1,
        },
      });
      const text = (data.structuredContent as { segments: { text: string }[] })
        .segments[0].text;
      assert.equal(
        [...text]
          .slice(offset, offset + Number(u.searchParams.get('length')))
          .join(''),
        source.text,
      );
      const reader = await context.newPage();
      await reader.goto(source.previewUrl);
      await reader
        .locator('.markdown-paper [data-citation="true"]')
        .filter({ hasText: source.text })
        .first()
        .waitFor();
      await reader.close();
    }
    const unknown = await client.callTool({name:'compare_documents',arguments:{
      question:'제우스 사업의 검수 기한은 제안요청서와 최근 회의록에서 어떻게 다른가요?',
      responseMode:'compact',limit:2,
    }});
    assert.equal((unknown.structuredContent as Comparison).books.length,0);

    await document(
      second.id,
      'other-proposal.md',
      'proposal',
      '헤르메스',
      '# 헤르메스\n\n검수 기한은 납품 후 20일입니다.',
    );
    while (
      await extractNext(db, async (key, id, tx) => {
        const { s3, bucket } = await storage.resolveStorage(id, tx);
        return (
          await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        ).Body as Readable;
      })
    ) {}
    while (await indexNext(db, embeddings)) {}
    const ambiguous = await client.callTool({
      name: 'compare_documents',
      arguments: {
        question:
          '이 사업의 검수 기한은 제안요청서와 최근 회의록에서 어떻게 다른가요?',
        responseMode: 'compact',
        limit: 2,
      },
    });
    assert.ok((ambiguous.structuredContent as Comparison).books.length <= 1);

    const filtered = await client.callTool({
      name: 'search_passages',
      arguments: { question, folderId: second.id },
    });
    const results = (
      filtered.structuredContent as { results: { fileId: string; root: string }[] }
    ).results;
    assert.ok(results.some((x) => x.fileId === meeting));
    assert.ok(results.every((x) => x.fileId !== proposal && x.root === 'NAVER 자료'));
    await page.getByLabel('검색 저장소').selectOption(second.id);
    await page.getByLabel('내 문서에 질문하기').fill(question);
    await page.getByLabel('내 문서에 질문하기').press('Enter');
    const scoped = page.locator('.evidence-turn').last();
    await scoped
      .locator('a[href*="file=' + meeting + '"]')
      .first()
      .waitFor();
    assert.equal(
      await scoped.locator('a[href*="file=' + proposal + '"]').count(),
      0,
    );

    // Warm cache does not retain search results or access.
    await db.query(
      'UPDATE doc_artcl SET del_grp_idntfr=artcl_idntfr,del_dt=now() WHERE artcl_idntfr=$1',
      [meeting],
    );
    const afterTrash = await client.callTool({
      name: 'compare_documents',
      arguments: { question, responseMode: 'compact', limit: 2 },
    });
    assert.ok(
      !(afterTrash.structuredContent as Comparison).books.some(
        (x) => x.fileId === meeting,
      ),
    );
    assert.equal(
      (
        await context.request.get(origin + '/api/files/' + meeting + '/text')
      ).status(),
      404,
    );
    await db.query('DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1', [
      owner,
    ]);
    const denied = await context.request.post(origin + '/api/search/passages', {
      headers: { Origin: origin },
      data: { question, compare: true },
    });
    assert.equal(denied.status(), 403);
    assert.equal(
      (
        await context.request.get(origin + '/api/files/' + proposal + '/text')
      ).status(),
      403,
    );
    assert.ok(
      (afterTrash.structuredContent as Comparison).books.some(
        (x) => x.fileId === old,
      ),
    );
  },
);
