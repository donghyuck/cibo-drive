import { configuredEmbeddings, configuredInference } from './model-settings.js';
import { recordUsage } from './embedding-usage.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { migrate } from './database.js';
import { driveRouter } from './drive.js';
import { objectStorage } from './object-storage.js';

test(
  'Model settings, usage isolation and verified live updates',
  { timeout: 60000 },
  async (t) => {
    const connectionString = process.env.DATABASE_URL!;
    for (const value of [connectionString, process.env.S3_ENDPOINT!])
      assert.ok(['localhost', '127.0.0.1'].includes(new URL(value).hostname));
    const schema = 'models_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString });
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new pg.Pool({
      connectionString,
      options: '-c search_path=' + schema,
    });
    t.after(async () => {
      await db.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(db);
    await migrate(db);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CIBO_STORAGE_BINDING_MODE: 'managed',
      CIBO_STORAGE_MASTER_KEY: 'c'.repeat(64),
      CIBO_GITLAB_ORIGINS: 'https://gitlab.example.test',
      CIBO_GOOGLE_DRIVE_CLIENT_SECRET: 'fixture-secret',
    };
    const storage = objectStorage(env, db);
    t.after(() => storage.closeStorage());
    const app = express(),
      server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

    env.CIBO_EMBED_URL = origin + '/mock/embed';
    env.CIBO_TOPIC_URL = origin + '/mock/chat';
    env.CIBO_EMBED_MODEL = 'original';
    env.CIBO_EMBED_DIMENSIONS = '2';
    env.CIBO_EMBED_API_KEY = 'initial';
    delete env.CIBO_TOPIC_MODEL;
    const seen: string[] = [];
    app.post('/mock/:type', express.json(), (req, res) => {
      seen.push(req.headers.authorization ?? '');
      if (req.headers.authorization === 'Bearer invalid')
        return res.sendStatus(401);
      if (req.params.type === 'embed')
        return res.json({
          model: req.body.model,
          data: [{ index: 0, embedding: [1, 2] }],
          usage: { total_tokens: 100 },
        });
      res.json({
        model: req.body.model,
        choices: [{ message: { content: '{"topics":[]}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      });
    });
    const settings = {
      ...storage,
      db,
      origin,
      serverEnv: env,
      clientId: 'test',
      masterSubject: 'owner',
      embeddings: await configuredEmbeddings(db, env),
      verify: async (subject: string) => ({
        subject,
        email: subject + '@example.test',
      }),
    };
    app.use('/api', driveRouter(settings));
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
    const url = origin + '/api/admin/models';
    const save = (kind: string, data: object) =>
      owner.request.post(url + '/' + kind, { headers, data });
    const read = async () => (await owner.request.get(url)).json();
    assert.equal((await other.request.get(url)).status(), 403);
    assert.equal(
      (await other.request.get(origin + '/api/admin/indexing/usage')).status(),
      403,
    );
    const input = {
      revision: 0,
      enabled: true,
      model: 'sample',
      dimensions: 2,
      inputRate: 0.25,
      outputRate: null,
      key: 'embedding-key',
    };
    assert.equal((await save('embedding', input)).status(), 409);
    assert.equal(
      (
        await save('embedding', {
          ...input,
          confirmReindex: true,
          key: 'invalid',
        })
      ).status(),
      422,
    );
    assert.equal((await read()).embedding.model, 'original');
    assert.equal(
      (await save('embedding', { ...input, confirmReindex: true })).status(),
      200,
    );
    assert.equal(settings.embeddings?.model, 'sample@2');
    await (await configuredEmbeddings(db, env))!.embed(['test'], {
      space: 1,
      purpose: 'index',
    });
    assert.equal(seen.at(-1), 'Bearer embedding-key');
    assert.equal(
      (await save('embedding', { ...input, confirmReindex: true })).status(),
      409,
    );
    const chat = {
      ...input,
      model: 'example-chat',
      dimensions: 0,
      key: 'inference-key',
      outputRate: 2,
    };
    const result = await save('inference', chat);
    assert.equal(result.status(), 200, await result.text());
    const infer = await configuredInference(db, env);
    const response = await infer!(
      [1, 2].map((n) => ({
        segment: n,
        part: {
          unit: 'page' as const,
          start: n,
          end: n,
          text: '분석할 자료의 실제 문단과 인용한 페이지를 확인하고 평가할 수 있도록 합니다.',
        },
      })),
      false,
    );
    assert.equal(seen.at(-1), 'Bearer inference-key');
    for (const event of response.usage)
      await recordUsage(db, { space: 1, ...event });
    const report=await (await owner.request.get(origin+'/api/admin/indexing/usage')).json();
    assert.equal(report.daily.reduce((sum:number,row:{tokens:string})=>sum+Number(row.tokens),0),210);
    assert.ok(report.daily.every((row:{age:number})=>row.age===0||row.age===1));
    assert.ok(!JSON.stringify(await read()).includes('-key'));
    assert.ok(
      !JSON.stringify(
        (await db.query('SELECT * FROM model_setting')).rows,
      ).includes('-key'),
    );
    await db.query(`INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key)
      SELECT 1,r.artcl_idntfr,'자료-'||lpad(i::text,3,'0')||'.txt',gen_random_uuid() FROM doc_artcl r CROSS JOIN generate_series(1,123) i
      WHERE r.doc_space_idntfr=1 AND r.up_artcl_idntfr IS NULL AND r.storage_id=1`);
    for(const scope of ['team','admin']){
      const index=origin+'/api/'+scope+'/indexing';
      assert.equal((await owner.request.get(index+'?limit=1000')).status(),400);
      const first=await (await owner.request.get(index+'?limit=20')).json();
      const last=await (await owner.request.get(index+'?limit=20&offset=120')).json();
      assert.equal(first.entries.length,20);
      assert.equal(first.nextOffset,20);
      assert.equal(last.entries.length,3);
      assert.equal(last.nextOffset,null);
      assert.equal(last.entries[2].name,'자료-123.txt');
    }
    const batchUrl=origin+'/api/admin/indexing/reprocess';
    const candidate=(await (await owner.request.get(origin+'/api/admin/indexing?status=unindexed')).json()).entries[0];
    const item={id:candidate.id,status:'unindexed',revision:candidate.revision};
    const submit=(entry:typeof item)=>owner.request.post(batchUrl,{headers,data:{items:[entry]}});
    assert.equal((await other.request.post(batchUrl,{headers,data:{items:[item]}})).status(),403);
    assert.deepEqual(await (await submit({...item,revision:999})).json(),{queued:0,skipped:1});
    assert.deepEqual(await (await owner.request.post(batchUrl,{headers,data:{items:[item],root:randomUUID()}})).json(),{queued:0,skipped:1});
    const page = await owner.newPage();
    page.setDefaultTimeout(5500);
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const shot = async (name: string) => {
      if (process.env.MODEL_SHOTS)
        await page.screenshot({
          path: process.env.MODEL_SHOTS + '/' + name + '.png',
        });
    };
    try {
      await page.goto(origin);
      await page
        .locator('#desktop-sidebar summary[aria-label="계정 메뉴"]')
        .click();
      await button('설정').click();
      await button('AI Agent 연결').waitFor();
      await button('RAG 색인').click();
      await page.getByRole('region', { name: '전체 문서 색인 상태' }).waitFor();
      assert.equal(await page.getByLabel('모델 필터').count(), 0);
      const top=page.getByRole('navigation',{name:'색인 목록 상단 페이지'});
      await top.getByRole('button',{name:'마지막 페이지'}).click();
      await page.getByText('121–123 / 전체 123개').waitFor();
      await page.getByLabel('페이지당 표시 개수').selectOption('50');
      await page.getByText('1–50 / 전체 123개').waitFor();
      await top.getByRole('button',{name:'2페이지'}).click();
      await page.getByText('51–100 / 전체 123개').waitFor();
      await shot('pagination');
      const missing=page.getByRole('button',{name:/미색인/});
      await missing.click();
      await page.getByText('1–50 / 전체 123개').waitFor();
      assert.equal(await missing.getAttribute('aria-pressed'),'true');
      await page.getByLabel('자료-001.txt 재처리 선택').check();
      await shot('status-filter');
      await top.getByRole('button',{name:'마지막 페이지'}).click();
      await page.getByText('101–123 / 전체 123개').waitFor();
      await page.getByLabel('자료-123.txt 재처리 선택').check();
      await button('선택 2개 일괄 재처리').waitFor();
      await page.getByRole('button',{name:/처리 중·대기/}).click();
      await page.getByText('처리 중·대기 상태의 문서가 없습니다.').waitFor();
      await button('전체 보기').click();
      await page.getByText('1–50 / 전체 123개').waitFor();
      assert.equal(await button('시스템 색인').count(),0);
      assert.equal(await button('팀 색인').count(),0);
      await page.getByLabel('저장소 루트').selectOption({index:1});
      await page.getByText('1–50 / 전체 123개').waitFor();
      await page.getByLabel('페이지당 표시 개수').selectOption('100');
      await page.getByText('1–100 / 전체 123개').waitFor();
      await page.getByLabel('이 페이지 처리 가능 문서 선택').check();
      page.once('dialog',d=>d.accept());
      await button('선택 100개 일괄 재처리').click();
      await page.getByText(/색인 대기열 등록 100개/).waitFor();
      assert.deepEqual(await (await submit(item)).json(),{queued:0,skipped:1});
      await db.query(`INSERT INTO doc_artcl(doc_space_idntfr,up_artcl_idntfr,artcl_nm,s3_objt_key)
        SELECT 1,r.artcl_idntfr,f,gen_random_uuid() FROM doc_artcl r CROSS JOIN unnest(ARRAY['a.pdf','b.jpg','c.zip','d.hwp','e.xlsx','f.xyz']) f
        WHERE r.doc_space_idntfr=1 AND r.up_artcl_idntfr IS NULL AND r.storage_id=1`);
      await db.query(`INSERT INTO doc_artcl_txt(artcl_idntfr,prcs_stts_cd,fail_rsn)
        SELECT artcl_idntfr,CASE WHEN artcl_nm='a.pdf' THEN 'empty' ELSE 'failed' END,CASE WHEN artcl_nm='e.xlsx' THEN '암호화된 문서입니다.' END
        FROM doc_artcl WHERE artcl_nm IN ('a.pdf','e.xlsx')`);
      const report=await (await owner.request.get(origin+'/api/admin/indexing?status=ocr,hwp,archive,encrypted,missing')).json();
      assert.deepEqual(report.totals,{unindexed:23,extracting:100,ocr:2,hwp:1,archive:1,encrypted:1,missing:1});
      for(const row of report.entries)assert.equal((await (await submit({id:row.id,status:'extraction_failed',revision:row.revision})).json()).queued,0);
      await button('새로고침').click();
      await page.getByRole('button',{name:/OCR 필요/}).click();
      await page.getByText('1–2 / 전체 2개').waitFor();
      await shot('status-groups');
      await button('토큰 및 비용').click();
      await page.getByLabel('모델 필터').waitFor();
      assert.equal(await page.getByText('문서별 색인 상태').count(), 0);
      await page.getByText('210개', { exact: true }).waitFor();
      const chart=page.locator('.usage-trend');
      await chart.getByRole('combobox').selectOption('14');
      await chart.getByRole('button',{name:'추정 비용',exact:true}).click();
      await chart.locator('svg[role=img]').waitFor();
      await chart.getByRole('slider').press('Home');
      assert.equal(await chart.getByRole('slider').inputValue(),'0');
      await shot('usage');
      await button('AI 모델 설정').click();
      await page.getByRole('switch', { name: '추론 사용' }).waitFor();
      await shot('settings');
      const isbn = page.getByRole('switch', {
        name: 'ISBN으로 외부 서지정보 조회',
      });
      const initial = await isbn.isChecked();
      await isbn.click();
      await page.getByText('ISBN 보강 설정을 저장했습니다.').waitFor();
      assert.equal((await read()).isbnEnrichment, !initial);
      await page.setViewportSize({ width: 390, height: 850 });
      await page
        .locator('.settings-content')
        .evaluate((el) => (el.scrollTop = 0));
      await shot('mobile');
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      );
      assert.equal(
        (
          await save('inference', { ...chat, revision: 1, enabled: false })
        ).status(),
        200,
      );
      assert.equal(await configuredInference(db, env), undefined);
    } catch (e) {
      await shot('failure');
      throw e;
    }
  },
);
