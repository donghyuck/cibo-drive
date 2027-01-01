import {joinTeam} from './team-invite.fixture.test.js';
import { catalogTopicModel } from './catalog-topic-model.js';
import { passages as goldenPassages, questions as goldenQuestions, qualityMetrics, fusionBaseline } from '../fixtures/search-quality.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { catalogNext } from './document-catalog.js';
import { extractNext, thumbnailNext } from './document-text.js';
import { embeddingProvider, indexNext, retryIndex } from './embeddings.js';
import { materializeComparisonPassages } from './comparison-passages.js';
import { rebuildPassages } from './passages.js';
import { questionTerms, searchPassages } from './evidence-search.js';
import { Readable } from 'node:stream';
import { chromium } from 'playwright-core';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import pg from 'pg';
import express from 'express';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { driveRouter, type Settings } from './drive.js';
import { migrate } from './database.js';

test('team approval, space access and original file lifecycle', async (t) => {
  const env = process.env;
  assert.ok(
    env.DATABASE_URL &&
      env.S3_ENDPOINT &&
      env.S3_BUCKET &&
      env.S3_ACCESS_KEY_ID &&
      env.S3_SECRET_ACCESS_KEY,
  );
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Pool({ connectionString: env.DATABASE_URL });
  await setup.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString: env.DATABASE_URL,
    options: '-c search_path=' + schema,
  });
  const s3 = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
  });
  t.after(async () => {
    try {
      for (const { object_key } of (
        await db.query(
          'SELECT s3_objt_key AS object_key FROM doc_artcl WHERE s3_objt_key IS NOT NULL',
        )
      ).rows) {
        await s3.send(
          new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: object_key }),
        );
      }
    } finally {
      await db.end();
      await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
      await setup.end();
      s3.destroy();
    }
  });
  await Promise.all([migrate(db), migrate(db)]);
  assert.equal(
    (await db.query('SELECT count(*) FROM doc_artcl')).rows[0].count,
    '1',
  );
  const app = express();
  const origin = 'http://127.0.0.1:3000';
  let embedCalls = 0;
  const provider = env.CIBO_TEST_EMBED_URL
    ? embeddingProvider({
        CIBO_EMBED_URL: env.CIBO_TEST_EMBED_URL,
        CIBO_EMBED_MODEL: env.CIBO_TEST_EMBED_MODEL,
        CIBO_EMBED_DIMENSIONS: env.CIBO_TEST_EMBED_DIMENSIONS,
      })!
    : {
        model: 'fixture@2',
        embed: async (texts: string[]) => { embedCalls++; return texts.map((text) => [text.length, 1]); },
      };
  let memberPicture: string | undefined = 'https://untrusted.example/avatar.jpg';
  const settings: Settings = {
    embeddings: provider,
    db,
    s3,
    bucket: env.S3_BUCKET,
    origin,
    clientId: 'test',
    masterSubject: 'master',
    verify: async (credential) => {
      if (!['master', 'member'].includes(credential)) throw new Error();
      return { subject: credential, email: credential + '@example.com',
        picture: credential === 'member' ? memberPicture : undefined };
    },
  };
  app.use('/api/bootstrap', driveRouter({ ...settings, masterSubject: '' }));
  app.use('/api', driveRouter(settings));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  const base =
    'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/';
  const request = (path: string, cookie = '', init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: { cookie, origin, ...init.headers },
    });
  const post = (path: string, cookie: string, body: unknown) =>
    request(path, cookie, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  async function login(credential: string, path = 'login') {
    const res = await post(path, '', { credential });
    assert.equal(res.status, 204);
    return res.headers.get('set-cookie')!.split(';')[0];
  }
  const initial = await login('master', 'bootstrap/login');
  const personalMaster = await (await request('me', initial)).json();
  assert.equal(personalMaster.status, 'active');
  assert.equal(personalMaster.space_id, null);
  assert.equal(personalMaster.role, 'viewer');
  assert.equal((await request('admin/accounts', initial)).status, 403);
  const master = await login('master');
  const activated = await (await request('me', master)).json();
  assert.equal(activated.id, personalMaster.id);
  assert.equal(activated.status, 'active');
  assert.equal(activated.role, 'admin');
  assert.equal(
    (
      await db.query('SELECT oidc_issuer FROM user_acnt WHERE acnt_idntfr=$1', [
        activated.id,
      ])
    ).rows[0].oidc_issuer,
    'https://accounts.google.com',
  );
  const member = await login('member');
  const me = await (await request('me', member)).json();
  assert.equal(me.status, 'active');
  assert.equal(me.space_id, null);
  assert.equal(me.picture, null);
  assert.equal(
    (await (await request('me', await login('member'))).json()).id,
    me.id,
  );
  assert.equal((await request('folder', master)).status, 403);
  assert.equal((await request('admin/indexing', master)).status, 403);
  assert.equal((await request('admin/indexing', member)).status, 403);

  assert.equal((await request('folder', member)).status, 403);
  assert.equal((await request('admin/accounts', member)).status, 403);
  assert.equal(
    (await post('login', '', { credential: 'invalid' })).status,
    401,
  );
  assert.equal(
    (await post('mcp-tokens', member, { name: 'unjoined team', spaceId: 1 })).status,
    403,
  );
  const session = (cookie:string) => (path:string, data?:object) =>
    data ? post(path,cookie,data) : request(path,cookie);
  assert.equal((await post('admin/accounts/'+me.id,master,
    {status:'active',role:'editor',access:true})).status,409);
  const grant = async (status: string, role: string, access: boolean) => {
    const current=await db.query('SELECT root_acl_enabled FROM doc_space_acs_authrt WHERE acnt_idntfr=$1 AND default_yn',[me.id]);
    if(access&&!current.rowCount) await joinTeam(session(master),session(member),me.id);
    const roots=access&&(!current.rowCount||current.rows[0].root_acl_enabled) ? (await db.query('SELECT storage_id FROM doc_artcl WHERE doc_space_idntfr=1 AND up_artcl_idntfr IS NULL AND del_grp_idntfr IS NULL')).rows : undefined;
    const drivePermissions=roots?.map(root=>({storageId:root.storage_id,read:true,create:role!=='viewer',update:role!=='viewer',delete:role!=='viewer'}));
    assert.equal((await post('admin/accounts/' + me.id, master, {status,role,access,...(drivePermissions&&{drivePermissions})})).status,204);
  };
  await grant('active', 'editor', true);
  const verifier = 'a'.repeat(64);
  const legacyCallback = createHash('sha256')
    .update(origin + '/api/mcp')
    .digest('base64url')
    .slice(0, 12);
  const authorization = {
    client_id: 'cibo-codex',
    response_type: 'code',
    redirect_uri: 'http://127.0.0.1:49233/callback',
    state: 'test-state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'documents:read',
    resource: origin + '/api/mcp',
  };
  const approve = (extra = {}) =>
    post('oauth/approve', member, {
      ...authorization,
      approve: true,
      ...extra,
    });
  assert.equal(
    (
      await approve({
        redirect_uri: 'http://127.0.0.1:49233/callback/abcdefghijkl',
      })
    ).status,
    400,
  );
  const denied = await approve({
    redirect_uri: 'http://127.0.0.1:49233/callback/' + legacyCallback,
    approve: false,
  });
  const deniedUrl = new URL((await denied.json()).redirect);
  assert.equal(deniedUrl.searchParams.get('iss'), origin);
  assert.equal(deniedUrl.searchParams.get('error'), 'access_denied');
  const consent = await approve();
  assert.equal(consent.status, 200);
  const redirect = new URL((await consent.json()).redirect);
  assert.equal(redirect.searchParams.get('state'), authorization.state);
  assert.equal(redirect.searchParams.get('iss'), origin);
  const redeem = (extra: Record<string, string> = {}) =>
    request('oauth/token', '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: authorization.client_id,
        resource: authorization.resource,
        grant_type: 'authorization_code',
        code: redirect.searchParams.get('code')!,
        redirect_uri: authorization.redirect_uri,
        code_verifier: verifier,
        ...extra,
      }),
    });
  assert.equal((await redeem({ code_verifier: 'b'.repeat(64) })).status, 400);
  assert.equal(
    (
      await redeem({
        redirect_uri: 'http://127.0.0.1:49234/callback',
      })
    ).status,
    400,
  );
  assert.equal(
    (await approve({ redirect_uri: 'https://outside.example/callback' }))
      .status,
    400,
  );
  const chatgpt = {
    client_id: 'cibo-chatgpt',
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  };
  assert.equal((await approve({ redirect_uri: chatgpt.redirect_uri })).status, 400);
  assert.equal((await redeem(chatgpt)).status, 400);
  const chatConsent = await approve(chatgpt);
  assert.equal(chatConsent.status, 200);
  const code = new URL((await chatConsent.json()).redirect).searchParams.get('code')!;
  const chatTokens = await redeem({ ...chatgpt, code });
  assert.equal(chatTokens.status, 200);
  const chatIssued = await chatTokens.json();
  const chatRefresh = chatIssued.refresh_token;
  assert.equal((await request('knowledge-mcp', '', {headers: {Authorization: 'Bearer ' + chatIssued.access_token}})).status, 401);
  assert.equal((await redeem({grant_type:'refresh_token', refresh_token:chatRefresh})).status, 400);
  const chatConnection = (await (await request('mcp-tokens', member)).json()).find(
    (item: {name:string}) => item.name.startsWith('ChatGPT'),
  );
  assert.equal((await request('mcp-tokens/' + chatConnection.id, master, {method:'DELETE'})).status, 404);
  assert.equal((await request('mcp-tokens/' + chatConnection.id, member, {method:'DELETE'})).status, 204);
  assert.equal((await redeem({...chatgpt, grant_type:'refresh_token', refresh_token:chatRefresh})).status, 400);
  const knowledge = {
    ...chatgpt, client_id: 'cibo-knowledge', resource: origin + '/api/knowledge-mcp',
  };
  assert.equal((await approve({...knowledge, scope: 'documents:read documents:write'})).status, 400);
  assert.equal((await approve({...knowledge, resource: authorization.resource})).status, 400);
  const accepted = await approve({...knowledge, approveOriginals: true});
  assert.equal(accepted.status, 200);
  const knowledgeCode = new URL((await accepted.json()).redirect).searchParams.get('code')!;
  const issuedKnowledge = await redeem({...knowledge, code: knowledgeCode});
  assert.equal(issuedKnowledge.status, 200);
  const knowledgeIssued = await issuedKnowledge.json();
  const knowledgeToken = knowledgeIssued.access_token;
  assert.equal(knowledgeIssued.scope, 'documents:read');
  assert.equal((await redeem({...chatgpt, grant_type: 'refresh_token', refresh_token: knowledgeIssued.refresh_token})).status, 400);
  const requestInit = {headers: {Authorization: 'Bearer ' + knowledgeToken}};
  assert.equal((await request('mcp', '', requestInit)).status, 401);
  const reader = new Client({name: 'knowledge-test', version: '1'});
  await reader.connect(new StreamableHTTPClientTransport(new URL('knowledge-mcp', base), {requestInit}));
  assert.deepEqual((await reader.listTools()).tools.map(tool => tool.name).sort(),
    ['read_file_text', 'search_comparison_evidence', 'search_files', 'search_passages']);
  const knowledgeSearch = await reader.callTool({name: 'search_files', arguments: {query: 'knowledge-test-no-match'}});
  assert.notEqual(knowledgeSearch.isError, true);
  const knowledgeWrite = await reader.callTool({name: 'create_folder', arguments: {name: 'forbidden'}});
  assert.equal(knowledgeWrite.isError, true);
  await reader.close();
  const knowledgeConnection = (await (await request('mcp-tokens', member)).json()).find(
    (item: {name: string}) => item.name.startsWith('Cibo Knowledge'),
  );
  assert.equal(knowledgeConnection.originals, false);
  await grant('active', 'editor', false);
  assert.equal((await request('knowledge-mcp', '', requestInit)).status, 403);
  assert.equal((await redeem({...knowledge, grant_type: 'refresh_token', refresh_token: knowledgeIssued.refresh_token})).status, 400);
  await grant('active', 'editor', true);
  const refreshedKnowledge = await redeem({...knowledge, grant_type: 'refresh_token', refresh_token: knowledgeIssued.refresh_token});
  assert.equal(refreshedKnowledge.status, 200);
  const refreshedKnowledgeToken = (await refreshedKnowledge.json()).access_token;
  const refreshedInit = {headers: {Authorization: 'Bearer ' + refreshedKnowledgeToken}};
  assert.equal((await request('knowledge-mcp', '', refreshedInit)).status, 405);
  assert.equal((await request('mcp', '', refreshedInit)).status, 401);
  assert.equal((await request('mcp-tokens/' + knowledgeConnection.id, member, {method:'DELETE'})).status, 204);
  assert.equal((await request('knowledge-mcp', '', refreshedInit)).status, 401);
  assert.equal((await request('knowledge-mcp', '', requestInit)).status, 401);
  const redeemed = await redeem();
  assert.equal(redeemed.status, 200);
  const oauth = await redeemed.json();
  assert.equal((await redeem()).status, 400);
  const oauthConnection = (
    await (await request('mcp-tokens', member)).json()
  ).find((row: { oauth: boolean }) => row.oauth);
  assert.ok(oauthConnection);
  const oauthStatus = (token: string) =>
    request('mcp', '', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await oauthStatus(oauth.access_token)).status, 405);
  await db.query(
    "UPDATE mcp_acs_tkn SET expry_dt=now()-interval '1 second' WHERE tkn_idntfr=$1",
    [oauthConnection.id],
  );
  assert.equal((await oauthStatus(oauth.access_token)).status, 401);
  const refresh = (token: string) =>
    redeem({ grant_type: 'refresh_token', refresh_token: token });
  const renewed = await refresh(oauth.refresh_token);
  assert.equal(renewed.status, 200);
  const rotated = await renewed.json();
  assert.notEqual(rotated.refresh_token, oauth.refresh_token);

  assert.equal((await oauthStatus(rotated.access_token)).status, 405);
  await grant('active', 'editor', false);
  assert.equal((await oauthStatus(rotated.access_token)).status, 403);
  assert.equal((await refresh(rotated.refresh_token)).status, 400);
  await grant('active', 'editor', true);
  const separate = new URL((await (await approve()).json()).redirect);
  const separateTokens = await (
    await redeem({ code: separate.searchParams.get('code')! })
  ).json();
  assert.equal((await oauthStatus(separateTokens.access_token)).status, 405);

  // Simulate OAuth retry of a superseded credential after two rotations.
  const secondRotation = await refresh(rotated.refresh_token);
  assert.equal(secondRotation.status, 200);
  const latestOAuth = await secondRotation.json();
  assert.equal((await refresh(oauth.refresh_token)).status, 400);
  assert.equal((await oauthStatus(latestOAuth.access_token)).status, 401);
  assert.equal((await refresh(latestOAuth.refresh_token)).status, 400);
  assert.equal((await oauthStatus(separateTokens.access_token)).status, 405);

  const connections = await (await request('mcp-tokens', member)).json();
  assert.equal(connections.length, 1);
  assert.notEqual(connections[0].id, oauthConnection.id);
  assert.equal(
    (
      await request('mcp-tokens/' + connections[0].id, member, {
        method: 'DELETE',
      })
    ).status,
    204,
  );
  assert.equal((await refresh(separateTokens.refresh_token)).status, 400);
  const issue = await post('mcp-tokens', member, {
    name: 'Integration client',
  });
  assert.equal(issue.status, 201);
  const issued = await issue.json();
  const mcpEndpoint = new URL('mcp', base);
  const headers = { Authorization: 'Bearer ' + issued.token };
  assert.equal((await request('knowledge-mcp', '', {headers})).status, 401);
  const mcpStatus = async (extra: Record<string, string> = {}) =>
    (
      await fetch(mcpEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extra },
        body: '{}',
      })
    ).status;
  assert.equal(await mcpStatus(), 401);
  assert.equal(await mcpStatus({ cookie: member }), 401);
  assert.equal(
    await mcpStatus({
      Authorization:
        'Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJhY2NvdW50cy5nb29nbGUuY29tIn0.signature',
    }),
    401,
  );
  assert.equal(
    await mcpStatus({ ...headers, origin: 'https://elsewhere.example' }),
    403,
  );
  assert.equal((await request('me', '', { headers })).status, 401);
  assert.equal(
    (await request('mcp-tokens/' + issued.id, master, { method: 'DELETE' }))
      .status,
    404,
  );
  const listed = await (await request('mcp-tokens', member)).json();
  assert.equal(listed[0].id, issued.id);
  assert.ok(!JSON.stringify(listed).includes(issued.token));
  const client = new Client({ name: 'drive-mcp-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(mcpEndpoint, {
      requestInit: { headers },
    }),
  );
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
    'approve_google_svn_commit',
    'compare_documents',
    'connection_status',
    'get_comparison_covers',
    'get_file_metadata',
    'get_google_svn_commit_status',
    'get_label_context',
    'get_mail_draft_status',
    'get_workspace_permissions',
    'inspect_gitlab_ci',
    'list_document_types',
    'list_file_versions',
    'list_folder',
    'list_gitlab_projects',
    'list_google_svn_bindings',
    'list_mail_accounts',
    'list_mail_folders',
    'prepare_google_svn_commit',
    'prepare_mail_draft',
    'read_file_text',
    'read_gitlab_project',
    'read_mail',
    'read_mail_attachment',
    'review_google_svn_changes',
    'search_comparison_evidence',
    'search_document_notes',
    'search_files',
    'search_label_evidence',
    'search_mail',
    'search_passages',
    'send_approved_mail',
  ]);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  const readTool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    assert.ok(!result.isError);
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const root = (await (await request('folder', member)).json()).current.id;
  const parent = (
    await (await post('folders', member, { parent: root, name: '팀' })).json()
  ).id;
  const child = (
    await (await post('folders', member, { parent, name: '자료' })).json()
  ).id;
  const upload = (name: string, body: string) =>
    request('files?' + new URLSearchParams({ parent: child, name }), member, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    });
  assert.equal((await upload('invalid.exe', 'sample')).status, 400);
  assert.equal(
    (await upload('large.txt', 'x'.repeat(35 * 1024 * 1024 + 1))).status,
    413,
  );
  s3.middlewareStack.add(
    () => async () => {
      throw new Error('Simulated storage failure');
    },
    {
      step: 'initialize',
      name: 'simulateStorageFailure',
    },
  );
  try {
    assert.equal((await upload('저장실패.txt', 'sample')).status, 500);
  } finally {
    s3.middlewareStack.remove('simulateStorageFailure');
  }
  assert.deepEqual(
    (await (await request('folder?id=' + child, member)).json()).entries,
    [],
  );
  const data = '첫 문서\n';
  const saved = await upload('회의록.md', data);
  assert.equal(saved.status, 201);
  const { id } = await saved.json();
  const notePath='files/'+id+'/notes';
  const noteRes=await post(notePath,member,{title:'책 소개',body:'미키 할러의 사건을 해리 보슈가 검토합니다.'});
  assert.equal(noteRes.status,201);
  const noteId=(await noteRes.json()).id;
  const hitNotes=(await (await request('search?q='+encodeURIComponent('미키 할러 해리 보슈')+'&cards=1&folders=1',member)).json());
  assert.equal(hitNotes.length,1);
  assert.equal(hitNotes[0].note_match.id,noteId);
  assert.equal(hitNotes[0].note_count,1);
  const cited=await readTool('search_document_notes',{fileId:id,query:'해리 보슈'});
  assert.equal(cited.results[0].sourceType,'document_note');
  assert.equal('authorPicture' in cited.results[0],false);
  assert.equal(cited.results[0].citationUrl,origin+'/notes?id='+noteId);
  assert.equal((await request('notes/'+noteId,master)).status,403);
  const sourceNote=await (await request('notes/'+noteId,member)).json();
  assert.equal(sourceNote.title,'책 소개');
  assert.equal(sourceNote.authorPicture,null);
  const verifiedPicture='https://lh3.googleusercontent.com/fixture-note-avatar';
  memberPicture=verifiedPicture;
  const refreshedSession=await login('member');
  assert.equal((await post('logout',refreshedSession,{})).status,204);
  const avatarPath='notes/'+noteId+'/author-avatar';
  assert.equal((await (await request('notes/'+noteId,member)).json()).authorPicture,'/api/'+avatarPath);
  assert.equal((await (await request(notePath,member)).json())[0].authorPicture,'/api/'+avatarPath);
  const realFetch=globalThis.fetch;
  let avatarFetches=0;
  const avatarBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ0YAAAAASUVORK5CYII=','base64');
  const avatarFetch=t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL,init?:RequestInit)=>{
    if(url!==verifiedPicture)return realFetch(url,init);
    avatarFetches++;
    assert.equal(init?.redirect,'error');
    return new Response(avatarBytes,{headers:{'Content-Type':'image/png'}});
  });
  try {
    assert.equal((await request(avatarPath)).status,401);
    for(const response of await Promise.all([request(avatarPath,member),request(avatarPath,member)])){
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'),'image/png');
      assert.equal(response.headers.get('cache-control'),'private, no-store');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),avatarBytes);
    }
    assert.equal((await request(avatarPath,member)).status,200);
    assert.equal((await request(avatarPath,master)).status,403);
    assert.equal(avatarFetches,1);
  } finally {
    avatarFetch.mock.restore();
  }
  memberPicture=undefined;
  await login('member');
  assert.equal((await (await request('notes/'+noteId,member)).json()).authorPicture,null);
  assert.equal((await request(avatarPath,member)).status,404);
  assert.equal((await request('notes/'+noteId,member,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({title:'책 소개',body:'미키 할러와 해리 보슈',expectedUpdatedAt:sourceNote.updatedAt})})).status,204);
  assert.equal((await request('notes/'+noteId,member,{method:'DELETE'})).status,204);
  assert.deepEqual((await readTool('search_document_notes',{fileId:id})).results,[]);

  const extractOne = () =>
    extractNext(db, async (key) => {
      const object = await s3.send(
        new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }),
      );
      return object.Body as Readable;
    });
  const textUrl = 'files/' + id + '/text';
  assert.equal((await request(textUrl, member)).status, 202);
  assert.deepEqual((await Promise.all([extractOne(), extractOne()])).sort(), [
    false,
    true,
  ]);
  const firstText = await (await request(textUrl, member)).json();
  assert.equal(firstText.status, 'ready');
  assert.deepEqual(firstText.segments, [
    { unit: 'line', start: 1, end: 1, text: '첫 문서' },
  ]);
  const sharePath='files/'+id+'/shares';
  const shareOptions={expiresAt:new Date(Date.now()+3600000).toISOString(),allowDownload:false};
  assert.equal((await post(sharePath,member,{...shareOptions,expiresAt:new Date(0).toISOString()})).status,400);
  assert.equal((await post(sharePath,master,shareOptions)).status,403);
  const issueShare=async (allowDownload:boolean)=>{
    const issued=await post(sharePath,member,{...shareOptions,allowDownload});
    assert.equal(issued.status,201);
    const link=await issued.json();
    return {id:link.id,token:link.path.split('#')[1]};
  };
  const viewOnly=await issueShare(false);
  const guestView=await post('shared/view','',{token:viewOnly.token});
  assert.equal((await guestView.json()).text,'첫 문서');
  assert.equal((await post('shared/download','',{token:viewOnly.token})).status,403);
  const shares=await (await request(sharePath,member)).json();
  assert.equal(JSON.stringify(shares).includes(viewOnly.token),false);
  assert.deepEqual(shares[0].history.map((h:any)=>[h.action,h.allowed]),[['download',false],['view',true]]);
  assert.equal((await request(sharePath+'/'+viewOnly.id,member,{method:'DELETE'})).status,204);
  assert.equal((await post('shared/view','',{token:viewOnly.token})).status,404);
  const downloadable=await issueShare(true);
  assert.equal(await (await post('shared/download','',{token:downloadable.token})).text(),data);
  await db.query("UPDATE team_file_share SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1",[downloadable.id]);
  assert.equal((await post('shared/download','',{token:downloadable.token})).status,403);
  assert.equal((await post('shared/view','',{token:downloadable.token})).status,404);
  const membershipShare=await issueShare(true);
  const passages = async () =>
    (
      await db.query(
        'SELECT srch_sctn_list FROM doc_artcl_txt WHERE artcl_idntfr=$1',
        [id],
      )
    ).rows[0].srch_sctn_list;
  const expectedPassages = [
    { ...firstText.segments[0], segment: 0, offset: 0 },
  ];
  assert.deepEqual(await passages(), expectedPassages);
  // Old extracted rows start with NULL after migration.
  await db.query(
    'UPDATE doc_artcl_txt SET srch_sctn_list=NULL WHERE artcl_idntfr=$1',
    [id],
  );
  assert.deepEqual(
    (await Promise.all([rebuildPassages(db), rebuildPassages(db)])).sort(),
    [false, true],
  );
  assert.deepEqual(await passages(), expectedPassages);
  await db.query(
    "UPDATE doc_artcl_txt SET srch_sctn_list='[{},{}]' WHERE artcl_idntfr=$1",
    [id],
  );
  assert.equal(await rebuildPassages(db, id), true);
  assert.deepEqual(await passages(), expectedPassages);
  // Enable indexing after the first file already has passages.
  const vectorsFor = async (fileId: string) =>
    (
      await db.query(
        'SELECT sctn_sn,emb_vctr FROM doc_sctn_idx WHERE artcl_idntfr=$1 ORDER BY sctn_sn',
        [fileId],
      )
    ).rows;
  assert.deepEqual(
    (
      await Promise.all([indexNext(db, provider), indexNext(db, provider)])
    ).sort(),
    [false, true],
  );
  const initialIndex = await vectorsFor(id);
  const evidence = async () =>
    (await readTool('search_passages', { question: '어떤 기록이 남았나요?' }))
      .results;
  const connection = await readTool('connection_status');
  assert.equal(connection.authenticated, true);
  assert.equal(connection.readyFiles, 1);
  assert.equal(connection.searchStatus, 'ready');
  const [hit] = await evidence();
  assert.equal(hit.fileId, id);
  assert.equal(hit.name, '회의록.md');
  assert.deepEqual([hit.unit, hit.start, hit.end], ['line', 1, 1]);
  assert.equal(hit.text, data.trim());
  assert.equal(hit.downloadUrl, new URL('/api/files/' + id, origin).href);
  assert.equal(await (await request('files/' + id, member)).text(), data);
  assert.equal(initialIndex.length, 1);
  assert.equal(await retryIndex(db, id), false);
  assert.equal((await upload('회의록.md', '다른 내용')).status, 409);
  const entries = (await (await request('folder?id=' + child, member)).json())
    .entries;
  assert.equal(entries.length, 1);
  const registered = entries[0].registered_at;
  assert.ok(Number.isFinite(Date.parse(registered)));
  assert.deepEqual(entries[0], {
    id,
    name: '회의록.md',
    folder: false,
    size: Buffer.byteLength(data),
    registered_at: registered,
    thumbnail: { image: false, pending: true, excerpt: null },
    document_type: 'unclassified',
    project: null,
    knowledge_state: 'ready',
    keywords: [],
  });
  const info = await (await request('files/' + id + '/info', member)).json();
  assert.equal(info.name, '회의록.md');
  assert.equal(info.size, Buffer.byteLength(data));
  assert.equal(info.knowledge_state, 'ready');
  assert.equal((await request('files/' + id + '/info', master)).status, 403);
  const key = (
    await db.query(
      'SELECT s3_objt_key AS object_key FROM doc_artcl WHERE artcl_idntfr=$1',
      [id],
    )
  ).rows[0].object_key;
  assert.equal((await readTool('list_folder')).folder.id, root);
  assert.equal(
    (await readTool('list_folder', { folderId: child })).entries[0].id,
    id,
  );
  assert.equal(
    (await readTool('get_file_metadata', { fileId: id })).size,
    Buffer.byteLength(data),
  );
  assert.deepEqual(
    (await readTool('read_file_text', { fileId: id })).segments,
    firstText.segments,
  );
  const anonymous = await fetch(
    env.S3_ENDPOINT + '/' + env.S3_BUCKET + '/' + key,
  );
  // Private S3 implementations can deny access or conceal object existence.
  assert.ok(
    [403, 404].includes(anonymous.status),
    'anonymous object read must be denied',
  );
  const download = 'files/' + id;
  assert.equal(await (await request(download, member)).text(), data);
  assert.equal((await request(download, master)).status, 403);
  await grant('pending', 'editor', true);
  assert.equal((await request(download, member)).status, 403);
  await grant('active', 'editor', true);
  assert.equal((await post('shared/view','',{token:membershipShare.token})).status,404);
  await grant('active', 'viewer', true);
  assert.equal((await request(sharePath,member)).status,403);
  assert.equal((await post(sharePath,member,shareOptions)).status,403);
  assert.equal((await post('shared/view','',{token:membershipShare.token})).status,404);
  assert.equal((await post('folders', member, { name: '차단' })).status, 403);
  assert.equal((await upload('차단.txt', 'x')).status, 403);
  assert.equal(await (await request(download, member)).text(), data);
  const preview = download + '/preview';
  let reads = 0;
  s3.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === 'GetObjectCommand') reads++;
      return next(args);
    },
    { step: 'initialize', name: 'countPreviewReads' },
  );
  try {
    const [head, first, tail] = await Promise.all([
      request(preview, member, { method: 'HEAD' }),
      request(preview, member, { headers: { Range: 'bytes=0-2' } }),
      request(preview, member, { headers: { Range: 'bytes=-1' } }),
    ]);
    assert.equal(head.status, 200);
    assert.equal(first.status, 206);
    assert.equal(
      first.headers.get('content-range'),
      'bytes 0-2/' + Buffer.byteLength(data),
    );
    assert.equal(await first.text(), '첫');
    assert.equal(await tail.text(), '\n');
    assert.equal(await (await request(preview, member)).text(), data);
    assert.equal(
      (await request(preview, member, { headers: { Range: 'bytes=999-' } }))
        .status,
      416,
    );
    assert.equal(reads, 1);
  } finally {
    s3.middlewareStack.remove('countPreviewReads');
  }
  const change = (target: string, action: string, body: object = {}) =>
    post('entries/' + target + '/' + action, member, body);
  const search = async (q: string) =>
    (await request('search?' + new URLSearchParams({ q }), member)).json();
  const folderRows = async (parentId: string) =>
    (await (await request('folder?id=' + parentId, member)).json()).entries;
  for (const action of ['rename', 'move', 'trash', 'restore'])
    assert.equal((await change(id, action)).status, 403);
  assert.equal((await request('trash', member)).status, 403);
  await grant('active', 'editor', true);
  assert.equal((await change(root, 'trash')).status, 400);
  assert.equal((await change(parent, 'move', { parent: child })).status, 400);
  assert.equal((await change(child, 'move', { parent: child })).status, 400);
  assert.equal((await change(id, 'rename', { name: '파일.pdf' })).status, 400);
  assert.equal(
    (await change(id, 'rename', { name: 'Report_100%.md' })).status,
    204,
  );
  assert.deepEqual(await search('회의록'), []);
  assert.equal((await search('report_100%'))[0].id, id);
  assert.equal(
    (await change(id, 'move', { parent, expectedParent: root })).status,
    409,
  );
  assert.equal(
    (await change(id, 'move', { parent, expectedParent: child })).status,
    204,
  );
  assert.equal((await folderRows(child)).length, 0);
  assert.equal(
    (await folderRows(parent)).find((x: { id: string }) => x.id === child)
      .file_count,
    0,
  );
  assert.equal(
    (await folderRows(root)).find((x: { id: string }) => x.id === parent)
      .file_count,
    1,
  );
  assert.equal(
    (await folderRows(parent)).find((x: { id: string }) => x.id === id)
      .registered_at,
    registered,
  );
  assert.ok(
    (await folderRows(parent)).some((x: { id: string }) => x.id === id),
  );
  assert.deepEqual((await search('100%'))[0].location, ['팀 문서 공간', '팀']);
  assert.deepEqual(
    (await readTool('search_files', { query: '회의록' })).entries,
    [],
  );
  const moved = (
    await readTool('search_files', { query: 'report', folderId: parent })
  ).entries[0];
  assert.equal(moved.id, id);
  assert.deepEqual(moved.location, ['팀 문서 공간', '팀']);
  assert.equal(
    (await readTool('get_file_metadata', { fileId: id })).name,
    'Report_100%.md',
  );
  const destinations = await (
    await request('destinations/' + id, member)
  ).json();
  assert.equal(
    destinations.find((x: { id: string }) => x.id === root).file_count,
    1,
  );
  const beforeTrash=await issueShare(true);
  assert.equal((await change(child, 'trash')).status, 204);
  assert.equal((await change(parent, 'trash')).status, 204);
  assert.equal((await request(textUrl, member)).status, 404);
  for (const name of ['get_file_metadata', 'read_file_text'])
    assert.equal((await call(name, { fileId: id })).isError, true);
  assert.deepEqual(
    (await readTool('search_files', { query: 'report' })).entries,
    [],
  );
  assert.deepEqual(await search('Report'), []);
  assert.deepEqual(await folderRows(root), []);
  assert.equal((await request(download, member)).status, 404);
  assert.equal(
    (await request(preview, member, { headers: { Range: 'bytes=0-2' } }))
      .status,
    404,
  );
  assert.equal(
    (await post('folders', member, { parent, name: '숨은 폴더' })).status,
    404,
  );
  assert.equal((await change(child, 'restore')).status, 409);
  const trash = await (await request('trash', member)).json();
  assert.deepEqual(
    trash.map((x: { id: string }) => x.id).sort(),
    [child, parent].sort(),
  );
  const replacement = await post('folders', member, {
    parent: root,
    name: '팀',
  });
  assert.equal(replacement.status, 201);
  assert.equal((await change(parent, 'restore')).status, 409);
  assert.equal(
    (await change(parent, 'restore', { name: '복원된 팀' })).status,
    204,
  );
  assert.equal((await request('folder?id=' + child, member)).status, 404);
  assert.equal((await change(child, 'restore')).status, 204);
  assert.equal((await post('shared/view','',{token:beforeTrash.token})).status,404);
  assert.deepEqual((await search('Report'))[0].location, [
    '팀 문서 공간',
    '복원된 팀',
  ]);
  assert.equal(await (await request(download, member)).text(), data);
  assert.equal(await (await request(preview, member)).text(), data);
  assert.equal(
    (
      await db.query(
        'SELECT s3_objt_key FROM doc_artcl WHERE artcl_idntfr=$1',
        [id],
      )
    ).rows[0].s3_objt_key,
    key,
  );
  const sibling = (await replacement.json()).id;
  const moves = await Promise.all([
    change(sibling, 'move', { parent }),
    change(parent, 'move', { parent: sibling }),
  ]);
  assert.deepEqual(moves.map((r) => r.status).sort(), [204, 400]);
  for (const [name, bytes, expected] of [
    ['empty.txt', '   ', 'empty'],
    ['invalid.pdf', 'not a PDF', 'failed'],
  ]) {
    const uploaded = await upload(name, bytes);
    assert.equal(uploaded.status, 201);
    const file = 'files/' + (await uploaded.json()).id;
    assert.equal(await extractOne(), true);
    const result = await (await request(file + '/text', member)).json();
    assert.equal(result.status, expected);
    assert.equal(await (await request(file, member)).text(), bytes);
    if (expected === 'failed') {
      assert.ok(result.reason);
      assert.equal((await post(file + '/text/retry', member, {})).status, 204);
      assert.equal((await request(file + '/text', member)).status, 202);
      await extractOne();
    }
  }
  assert.equal(
    (await (await request(textUrl, member)).json()).name,
    'Report_100%.md',
  );
  const epub = await (
    await import('node:fs/promises')
  ).readFile(new URL('../fixtures/sample.epub', import.meta.url));
  const book = await request(
    'files?' + new URLSearchParams({ parent: child, name: 'sample.EPUB' }),
    member,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(epub),
    },
  );
  assert.equal(book.status, 201);
  const bookId = (await book.json()).id;
  const bookPath = 'files/' + bookId;
  assert.deepEqual(
    Buffer.from(await (await request(bookPath, member)).arrayBuffer()),
    epub,
  );
  assert.equal(await extractOne(), true);
  // First confirm this upload is indexed without an explicit file ID.
  assert.equal(await indexNext(db, provider), true);
  assert.ok((await vectorsFor(bookId)).length >= 3);
  // Exercise a partially completed multi-batch file with short fixture text.
  await db.query(
    `UPDATE doc_artcl_txt SET srch_sctn_list=(
    SELECT jsonb_agg(srch_sctn_list->(i%3) ORDER BY i) FROM generate_series(0,9) i
  ) WHERE artcl_idntfr=$1`,
    [bookId],
  );
  assert.equal(await indexNext(db, provider), true);
  assert.equal((await vectorsFor(bookId)).length, 8);
  // Fail only this new upload, then rebuild its passages while a retry is in flight.
  const fail = {
    ...provider,
    embed: async () => {
      throw new Error('Embedding HTTP 429');
    },
  };
  assert.equal(await indexNext(db, fail), true);
  assert.equal(await indexNext(db, provider), false);
  assert.equal((await request('admin/indexing', member)).status, 403);
  await db.query(
    'INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) SELECT acnt_idntfr,1,role_cd FROM user_acnt WHERE acnt_idntfr=$1',
    [activated.id],
  );
  const failedQueue = await (await request('admin/indexing', master)).json();
  const failedBook = failedQueue.entries.find(
    (entry: { id: string }) => entry.id === bookId,
  );
  assert.equal(failedBook.status, 'failed');
  assert.equal(failedBook.reason, 'Embedding HTTP 429');
  assert.equal(failedBook.indexed, 8);
  assert.equal(
    (
      await post('admin/indexing/' + bookId + '/retry', member, {
        stage: 'index',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await post('admin/indexing/' + bookId + '/retry', master, {
        stage: 'index',
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await post('admin/indexing/' + bookId + '/retry', master, {
        stage: 'index',
      })
    ).status,
    409,
  );
  const pendingQueue = await (await request('admin/indexing', master)).json();
  const pendingBook = pendingQueue.entries.find(
    (entry: { id: string }) => entry.id === bookId,
  );
  assert.equal(pendingBook.status, 'pending');
  assert.equal(pendingBook.reason, null);
  assert.equal(pendingBook.indexed, 8);
  const extractionFailure = failedQueue.entries.find(
    (r: { status: string }) => r.status === 'extraction_failed',
  );
  assert.ok(extractionFailure?.reason);
  assert.equal(
    (
      await post('admin/indexing/' + extractionFailure.id + '/retry', master, {
        stage: 'extraction',
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await post('admin/indexing/' + extractionFailure.id + '/retry', master, {
        stage: 'extraction',
      })
    ).status,
    409,
  );
  await db.query('DELETE FROM doc_space_acs_authrt WHERE acnt_idntfr=$1', [
    activated.id,
  ]);

  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const retrying = indexNext(db, {
    ...provider,
    embed: async (texts) => {
      entered();
      await gate;
      assert.equal(texts.length, 2);
      return provider.embed(texts);
    },
  });
  await started;
  const changed = db.query(
    'UPDATE doc_artcl_txt SET srch_sctn_list=jsonb_build_array(srch_sctn_list->1) WHERE artcl_idntfr=$1',
    [bookId],
  );
  resume();
  await Promise.all([retrying, changed]);
  assert.deepEqual(await vectorsFor(bookId), []);
  assert.equal(await indexNext(db, provider), true);
  const latest = await vectorsFor(bookId);
  const latestText = (
    await db.query(
      "SELECT srch_sctn_list->0->>'text' AS text,idx_stts_cd FROM doc_artcl_txt WHERE artcl_idntfr=$1",
      [bookId],
    )
  ).rows[0];
  assert.equal(latestText.idx_stts_cd, 'ready');
  const [expectedVector] = await provider.embed([latestText.text]);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].sctn_sn, 0);
  assert.equal(latest[0].emb_vctr.length, expectedVector.length);
  assert.ok(
    latest[0].emb_vctr.every(
      (v: number, i: number) => Math.abs(v - expectedVector[i]) < 0.0001,
    ),
  );
  assert.deepEqual(await vectorsFor(id), initialIndex);
  assert.equal(await indexNext(db, provider), false);
  const top = await readTool('search_passages', {
    question: latestText.text,
    limit: 1,
  });
  assert.equal(top.results.length, 1);
  assert.equal(top.results[0].fileId, bookId);
  assert.equal(top.results[0].unit, 'chapter');
  if (!env.CIBO_TEST_EMBED_URL) {
    const questions = [
      '가람 공방이 루멘에 장기 투자한 이유는?',
      '은빛 패널의 냉각 방식을 변경한 이유는?',
    ];
    const texts = [
      '가람 공방의 공급 일정이다.',
      '가람 공방의 신제품 행사다.',
      '가람 공방의 이번 분기 출하다.',
      '가람 공방은 루멘 GPU 연구에 장기 투자를 결정했다. 반복 실험 시간을 줄이기 위해서다.',
      '은빛 패널의 냉각 방식을 변경했다. 온도 편차를 줄이기 위해서다.',
    ];
    const res = await upload('실험 회의록.txt', texts.join('\n'));
    assert.equal(res.status, 201);
    const fixtureId = (await res.json()).id;
    const source = texts.join('\n');
    let pos = 0;
    const snippets = texts.map((text) => {
      const passage = {
        unit: 'line',
        start: 1,
        end: 1,
        segment: 0,
        offset: pos,
        text,
      };
      pos += Array.from(text).length + 1;
      return passage;
    });
    await db.query(
      `UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2,srch_sctn_list=$3
      WHERE artcl_idntfr=$1`,
      [
        fixtureId,
        JSON.stringify([{ unit: 'line', start: 1, end: 1, text: source }]),
        JSON.stringify(snippets),
      ],
    );
    await db.query(
      "UPDATE doc_artcl_txt SET idx_stts_cd='ready',idx_mdl_nm=$2 WHERE artcl_idntfr=$1",
      [fixtureId, provider.model],
    );
    // All three event passages outrank the direct answers by cosine alone.
    for (let n = 0; n < texts.length; n++)
      await db.query('INSERT INTO doc_sctn_idx VALUES ($1,$2,$3::real[])', [
        fixtureId,
        n,
        n < 3 ? [25, 1] : [2, 1],
      ]);
    for (let n = 0; n < questions.length; n++) {
      const ranked = await readTool('search_passages', {
        question: questions[n],
        limit: 10,
      });
      const direct = ranked.results.findIndex(
        (r: { text: string }) => r.text === texts[3 + n],
      );
      assert.ok(direct >= 0 && direct < 3);
      const local = ranked.results.filter(
        (r: { fileId: string }) => r.fileId === fixtureId,
      );
      assert.equal(local.length, 5);
      assert.ok(
        local.filter(
          (r: { score: number }) => r.score > ranked.results[direct].score,
        ).length >= 3,
      );
      const indexes = ranked.groups.find((g: number[]) => g.includes(direct));
      assert.equal(indexes.length, 5);
      assert.equal(
        new Set(indexes.map((i: number) => ranked.results[i].previewUrl)).size,
        5,
      );
      for (const hit of local) {
        const u = new URL(hit.previewUrl),
          offset = Number(u.searchParams.get('offset'));
        assert.equal(
          Array.from(source)
            .slice(offset, offset + Number(u.searchParams.get('length')))
            .join(''),
          hit.text,
        );
      }
      const web = await (
        await post('search/passages', member, { question: questions[n] })
      ).json();
      assert.ok(
        web.results
          .slice(0, 3)
          .some((r: { text: string }) => r.text === texts[3 + n]),
      );
    }
    const identifierQuery = {question:'가람 공방의 GPU 투자 이유는?',fileId:fixtureId,limit:3};
    const byIdentifier = await readTool('search_passages', identifierQuery);
    assert.equal(byIdentifier.results[0].text,texts[3]);
    const unscopedQuery = {question:identifierQuery.question,limit:3};
    const unscopedBefore = await readTool('search_passages', unscopedQuery);
    while (await materializeComparisonPassages(db)) {}
    const prepared = await db.query(
      `SELECT count(*)::int AS total,bool_and(search_body=lower(normalize(passage->>'text',NFC))) AS exact
       FROM doc_cmp_sctn WHERE artcl_idntfr=$1`, [fixtureId],
    );
    assert.ok(prepared.rows[0].total > 0 && prepared.rows[0].exact);
    assert.deepEqual(await readTool('search_passages',identifierQuery), byIdentifier);
    assert.deepEqual(await readTool('search_passages',unscopedQuery), unscopedBefore);
    await db.query('UPDATE doc_cmp_sctn SET search_body=NULL WHERE artcl_idntfr=$1',[fixtureId]);
    assert.deepEqual(await readTool('search_passages',identifierQuery), byIdentifier);
    assert.equal(await materializeComparisonPassages(db),true);
    assert.deepEqual(await readTool('search_passages',identifierQuery), byIdentifier);
    await change(fixtureId, 'trash');
  }
  // An indexed file in a different space must not appear even with an exact query.
  await db.query("INSERT INTO doc_space VALUES (2,'분리된 공간')");
  const foreignRoot = (
    await db.query(
      "INSERT INTO doc_artcl(doc_space_idntfr,artcl_nm) VALUES (2,'다른 루트') RETURNING artcl_idntfr",
    )
  ).rows[0].artcl_idntfr;
  await db.query(
    'UPDATE doc_artcl SET doc_space_idntfr=2,up_artcl_idntfr=$1 WHERE artcl_idntfr=$2',
    [foreignRoot, bookId],
  );
  const scoped = await readTool('search_passages', {
    question: latestText.text,
  });
  assert.deepEqual(
    scoped.results.map((hit: { fileId: string }) => hit.fileId),
    [id],
  );
  await db.query(
    'UPDATE doc_artcl SET doc_space_idntfr=1,up_artcl_idntfr=$1 WHERE artcl_idntfr=$2',
    [child, bookId],
  );
  const contents = await (await request(bookPath + '/chapters', member)).json();
  assert.equal(contents.status, 'ready');
  assert.deepEqual(
    contents.chapters.map((c: { title: string }) => c.title),
    ['구간 1', 'Part Two', 'Part Three'],
  );
  assert.deepEqual(
    (await readTool('get_file_metadata', { fileId: bookId })).chapters,
    contents.chapters,
  );
  const bookText = await readTool('read_file_text', {
    fileId: bookId,
    offset: contents.chapters[1].offset,
    limit: 1,
  });
  const noMatch = await readTool('search_passages', {
    question: '확인',
    fileId: bookId,
    range: { unit: 'chapter', start: 999, end: 999 },
  });
  assert.deepEqual(noMatch.results, []);
  const scopedText = await call('read_file_text', {
    fileId: bookId,
    range: { unit: 'chapter', start: 2, end: 2 },
    limit: 1,
  });
  const report = JSON.parse((scopedText.content as { text: string }[])[0].text);
  assert.deepEqual(report, scopedText.structuredContent);
  assert.deepEqual(report.segments, bookText.segments);
  assert.deepEqual(report.sourceLabels, ['Part Two · 구간 2']);
  assert.equal(report.remaining, 0);
  assert.equal(
    new URL(report.citations[0]).searchParams.get('segment'),
    String(contents.chapters[1].offset),
  );
  const first = await readTool('read_file_text', {
    fileId: bookId,
    range: { unit: 'chapter', start: 2, end: 3 },
    limit: 1,
  });
  assert.equal(first.remaining, 1);
  const last = await readTool('read_file_text', {
    fileId: bookId,
    range: { unit: 'chapter', start: 2, end: 3 },
    offset: first.nextOffset,
    limit: 1,
  });
  assert.equal(last.segments[0].start, 3);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(bookText.segments, [
    {
      unit: 'chapter',
      start: 2,
      end: 2,
      documentTitle: 'Sample',
      chapterTitle: 'Part Two',
      titleSource: 'toc',
      tocPath: ['Part Two'],
      href: 'page.xhtml#end',
      text: 'Second chapter',
    },
  ]);
  while (
    await thumbnailNext(
      db,
      async (key) =>
        (
          await s3.send(
            new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }),
          )
        ).Body as Readable,
    )
  ) {}
  const thumb = await request(bookPath + '/thumbnail', member);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await thumb.arrayBuffer()).readUInt16BE(0), 0xffd8);
  await change(bookId, 'trash');
  assert.ok(
    (await evidence()).every(
      (hit: { fileId: string }) => hit.fileId !== bookId,
    ),
  );
  assert.equal((await request(bookPath + '/thumbnail', member)).status, 404);
  assert.equal((await request(bookPath + '/chapters', member)).status, 404);
  assert.equal(
    (await call('read_file_text', { fileId: bookId })).isError,
    true,
  );
  await change(bookId, 'restore');
  assert.equal(
    (await post('admin/upload-policy', master, { limitMiB: 35 })).status,
    403,
  );
  // Restore the previously provisioned admin membership. A master cannot self-invite.
  await db.query("INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'admin')",[activated.id]);
  assert.equal(
    (
      await post('admin/accounts/' + activated.id, master, {
        status: 'active',
        role: 'admin',
        access: true,
      })
    ).status,
    204,
  );
  const policy = () => request('upload-policy', member).then((r) => r.json());
  const updateLimit = (limitMiB: unknown) =>
    post('admin/upload-policy', master, { limitMiB });
  assert.equal((await policy()).limitMiB, 35);
  assert.equal(
    (await post('admin/upload-policy', member, { limitMiB: 8 })).status,
    403,
  );
  for (const invalid of [0, 65, 1.5, '35', null])
    assert.equal((await updateLimit(invalid)).status, 400);
  const maxBytes = 35 * 1024 * 1024;
  const exact = await upload('boundary.txt', 'a'.repeat(maxBytes - 1) + 'Z');
  assert.equal(exact.status, 201);
  const boundary = await exact.json();
  assert.equal((await updateLimit(1)).status,200);
  assert.equal((await policy()).limitMiB,1);
  assert.equal((await upload('over.txt','a'.repeat(1024*1024+1))).status,413);
  const lastByte = await request('files/' + boundary.id + '/preview', member, {
    headers: { Range: 'bytes=-1' },
  });
  assert.equal(lastByte.status, 206);
  assert.equal(
    lastByte.headers.get('content-range'),
    `bytes ${maxBytes - 1}-${maxBytes - 1}/${maxBytes}`,
  );
  assert.equal(await lastByte.text(), 'Z');
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'create_folder'));
  const writeConsent = {scope:'documents:read documents:write',approveWrite:true};
  assert.equal((await approve({...writeConsent,approveWrite:false})).status,403);
  assert.equal((await approve({...writeConsent,scope:writeConsent.scope+' documents:edit'})).status,403);
  await grant('active','viewer',true);
  assert.equal((await approve(writeConsent)).status,403);
  await grant('active','editor',true);
  assert.equal((await approve({...writeConsent,scope:writeConsent.scope+' documents:trash'})).status,403);
  const writeAuth=await approve({...writeConsent,approveOriginals:true});
  const writeCode=new URL((await writeAuth.json()).redirect).searchParams.get('code')!;
  const writeCredentials=await (await redeem({code:writeCode})).json();
  assert.equal(writeCredentials.scope,writeConsent.scope);
  const uploader=new Client({name:'write-test',version:'1'});
  await uploader.connect(new StreamableHTTPClientTransport(mcpEndpoint,{requestInit:{headers:{Authorization:'Bearer '+writeCredentials.access_token}}}));
  t.after(()=>uploader.close());
  assert.ok(!(await uploader.listTools()).tools.some(tool=>tool.name==='prepare_file_replacement'));
  await db.query(`INSERT INTO ai_folder_policy(folder_id,space_id,mode,allow_create,allow_update,allow_delete)
      SELECT artcl_idntfr,doc_space_idntfr,'work',true,true,true FROM doc_artcl
      WHERE up_artcl_idntfr IS NULL AND doc_space_idntfr=1`);
  const makeFolder=async()=>await uploader.callTool({name:'create_folder',arguments:{name:'mcp-created'}});
  const created=await makeFolder();
  assert.ok(!created.isError,JSON.stringify(created.content));
  assert.deepEqual((await makeFolder()).structuredContent,created.structuredContent);
  const payload='MCP byte transfer';
  const fileHash=createHash('sha256').update(payload).digest('hex');
  assert.equal((await updateLimit(40)).status, 200);
  const largeTicket = await uploader.callTool({
    name: 'prepare_file_upload',
    arguments: {
      name: 'oversize.txt',
      size: 36 * 1024 * 1024,
      sha256: fileHash,
    },
  });
  assert.ok(!largeTicket.isError, JSON.stringify(largeTicket.content));
  assert.equal((await updateLimit(1)).status, 200);
  assert.equal(
    (
      await request('mcp-uploads', '', {
        method: 'PUT',
        body: 'x',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: 'Bearer ' + largeTicket._meta!.uploadToken,
        },
      })
    ).status,
    413,
  );
  assert.equal((await updateLimit(35)).status, 200);
  const ticket=await uploader.callTool({name:'prepare_file_upload',arguments:{name:'hello.txt',parentId:created.structuredContent!.id,size:payload.length,sha256:fileHash}});
  assert.ok(!ticket.isError,JSON.stringify(ticket.content));
  assert.ok(ticket._meta?.uploadToken);
  assert.ok(!JSON.stringify([ticket.content,ticket.structuredContent]).includes(String(ticket._meta.uploadToken)));
  const put=(data:string)=>request('mcp-uploads','',{method:'PUT',body:data,headers:{'content-type':'application/octet-stream',authorization:'Bearer '+ticket._meta!.uploadToken}});
  assert.equal((await put('x')).status,400);
  const written=await put(payload);
  assert.equal(written.status,200,await written.clone().text());
  const stored=await written.json();
  assert.equal(stored.sha256,fileHash);
  assert.deepEqual(await (await put(payload)).json(),stored);
  assert.equal(await (await request('files/'+stored.id,member)).text(),payload);
  const downloadArgs = {fileId:stored.id, revision:0};
  assert.ok((await call('prepare_file_download',downloadArgs)).isError);
  async function originalHeaders() {
    const result = await uploader.callTool({name:'prepare_file_download',arguments:downloadArgs});
    assert.ok(!result.isError);
    assert.equal(result.structuredContent?.sha256,fileHash);
    assert.ok(result._meta?.downloadToken);
    assert.ok(!JSON.stringify([result.content,result.structuredContent]).includes(String(result._meta.downloadToken)));
    return {authorization:'Bearer '+result._meta!.downloadToken};
  }
  const originalGrant = await originalHeaders();
  assert.equal((await request('mcp-downloads','',{headers:{...originalGrant,origin:'https://other.invalid'}})).status,403);
  assert.equal((await request('mcp-downloads','',{method:'HEAD',headers:originalGrant})).status,405);
  assert.equal(await (await request('mcp-downloads','',{headers:originalGrant})).text(),payload);
  assert.equal((await request('mcp-downloads','',{headers:originalGrant})).status,403);
  const beforeRevoke = await originalHeaders();
  // A new upload in a different folder must not repeat the current MCP original.
  assert.equal((await upload('다른 이름.txt',payload)).status,409);
  const second=await uploader.callTool({name:'prepare_file_upload',arguments:{name:'second.txt',parentId:root,size:payload.length,sha256:fileHash}});
  const duplicatePut=await request('mcp-uploads','',{method:'PUT',body:payload,headers:{
    'content-type':'application/octet-stream',authorization:'Bearer '+second._meta!.uploadToken}});
  assert.equal(duplicatePut.status,409);
  assert.match((await duplicatePut.json()).error,/hello\.txt/);
  await db.query('UPDATE doc_artcl SET file_sha256=NULL,file_sz=NULL WHERE artcl_idntfr=$1',[stored.id]);
  assert.equal((await upload('이전 형식.txt',payload)).status,409);
  assert.equal((await put(payload)).status,200);
  await change(stored.id,'trash');
  const fresh=await upload('재업로드.txt',payload);
  assert.equal(fresh.status,201);
  const freshId=(await fresh.json()).id;
  await db.query('UPDATE doc_artcl SET doc_space_idntfr=2,up_artcl_idntfr=$1 WHERE artcl_idntfr=$2',[foreignRoot,freshId]);
  assert.equal((await upload('공간 분리.txt',payload)).status,201);
  const racing = await Promise.all([upload('동시 A.txt','duplicate-race'),upload('동시 B.txt','duplicate-race')]);
  assert.deepEqual(racing.map(r=>r.status).sort(),[201,409]);
  await grant('active','viewer',true);
  assert.equal((await put(payload)).status,403);
  await grant('active','editor',true);
  const writeGrant=(await (await request('mcp-tokens',member)).json()).find((row:{name:string})=>row.name.includes('쓰기'));
  assert.equal((await request('mcp-tokens/'+writeGrant.id,member,{method:'DELETE'})).status,204);
  assert.equal((await request('mcp-downloads','',{headers:beforeRevoke})).status,403);
  assert.equal((await put(payload)).status,403);
  if (!env.CIBO_TEST_EMBED_URL) {
    const shelf = (
      await (
        await post('folders', member, { parent: root, name: '비교 서가' })
      ).json()
    ).id;
    const fixture = (file: string) =>
      fileURLToPath(new URL(file, import.meta.url));
    const documents: string[] = JSON.parse(
      execFileSync(
        fixture('../extraction/.venv/bin/python'),
        [fixture('../fixtures/comparison.py')],
        { encoding: 'utf8' },
      ),
    );
    const ids: string[] = [];
    const pdfName = '합성 AI 자료.pdf';
    for (const [i, bytes] of documents.entries()) {
      const name = i === 6 ? pdfName : '합성 자료 ' + i + '.epub';
      const response = await request(
        'files?' + new URLSearchParams({ parent: shelf, name }),
        member,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: Buffer.from(bytes, 'base64'),
        },
      );
      assert.equal(response.status, 201);
      ids.push((await response.json()).id);
    }
    while (await extractOne()) {}
    while (await indexNext(db, provider)) {}
    while (
      await thumbnailNext(
        db,
        async (key) =>
          (
            await s3.send(
              new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }),
            )
          ).Body as Readable,
      )
    ) {}
    while (await catalogNext(db)) {}
    const args = {
      question: 'Robotics 실험의 핵심은?',
      topic: 'Robotics',
      folderId: shelf,
    };
    let dbMs = 0,
      embeddingMs = 0;
    const queryDb = db.query.bind(db);
    const queryTimer = t.mock.method(db, 'query', async (...args: any[]) => {
      const started = performance.now();
      try {
        return await queryDb(...args);
      } finally {
        dbMs += performance.now() - started;
      }
    });
    const embed = provider.embed.bind(provider);
    const embedTimer = t.mock.method(
      provider,
      'embed',
      async (...args: any[]) => {
        const started = performance.now();
        try {
          return await embed(...args);
        } finally {
          embeddingMs += performance.now() - started;
        }
      },
    );
    let start = performance.now(),
      baselineBytes = 0,
      baselineCalls = 0;
    for (const fileId of ids) {
      for (const [name, input] of [
        ['search_passages', { fileId, question: args.question }],
        ['read_file_text', { fileId, limit: 10 }],
      ] as const) {
        const result = await call(name, input);
        assert.ok(!result.isError);
        baselineCalls++;
        baselineBytes += Buffer.byteLength(JSON.stringify(result));
      }
    }
    const baselineMs = performance.now() - start,
      baselineDb = dbMs,
      baselineEmbedding = embeddingMs;
    dbMs = 0;
    embeddingMs = 0;
    start = performance.now();
    const before = embedCalls;
    const result = await call('compare_documents', args);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.equal(embedCalls - before, 1);
    const comparisonMs = performance.now() - start;
    queryTimer.mock.restore();
    embedTimer.mock.restore();
    t.diagnostic(
      'fixture DB ms ' +
        baselineDb.toFixed(1) +
        ' → ' +
        dbMs.toFixed(1) +
        '; local embedding ms ' +
        baselineEmbedding.toFixed(2) +
        ' → ' +
        embeddingMs.toFixed(2),
    );
    const data = result.structuredContent as any;
    assert.equal(data.totalCandidates, 7);
    assert.equal(data.nextOffset, null);
    const pdf = data.books.find((book: { fileId: string }) => book.fileId === ids[6]);
    assert.equal(pdf.toc[0].label, 'Robotics reference');
    assert.equal(new URL(pdf.toc[0].previewUrl).searchParams.get('segment'), '0');
    assert.deepEqual(
      new Set(data.books.map((b: any) => b.fileId)),
      new Set(ids),
    );
    for (const book of data.books) {
      assert.equal(book.coverage, 'sampled');
      assert.ok(book.evidence.length > 0 && book.evidence.length <= 3);
      assert.equal(book.author, 'Cibo QA');
      if(book.name.endsWith('.epub'))assert.equal(book.title,'Sample');
      for (const hit of book.evidence) {
        const url = new URL(hit.previewUrl);
        assert.equal(url.searchParams.get('file'), book.fileId);
        const at = Number(url.searchParams.get('offset')),
          segment = Number(url.searchParams.get('segment'));
        const text = (
          await db.query(
            'SELECT src_sctn_list->$2::int AS part FROM doc_artcl_txt WHERE artcl_idntfr=$1',
            [book.fileId, segment],
          )
        ).rows[0].part.text;
        assert.equal(
          Array.from(text)
            .slice(at, at + Number(url.searchParams.get('length')))
            .join(''),
          hit.text,
        );
      }
    }
    assert.equal(data.books.filter((b: any) => b.hasCover).length, 6);
    assert.ok(!JSON.stringify(result.content).includes('/9j/'));
    const items = data.books.map((b: any) => ({
      fileId: b.fileId,
      revision: b.revision,
    }));
    const coverResponse = await call('get_comparison_covers', { items });
    assert.equal(
      Object.values(coverResponse._meta!.covers as object).filter(Boolean)
        .length,
      6,
    );
    assert.ok(!JSON.stringify(coverResponse.content).includes('/9j/'));
    t.diagnostic(
      'comparison fixture: baseline calls=' +
        baselineCalls +
        ' bytes=' +
        baselineBytes +
        ' ms=' +
        Math.round(baselineMs) +
        '; comparison calls=1 bytes=' +
        Buffer.byteLength(JSON.stringify(result)) +
        ' ms=' +
        Math.round(comparisonMs),
    );
    assert.ok(
      (result.content[0] as { text: string }).text.startsWith('| 도서 |'),
    );
    const partial = await call('compare_documents', {
      ...args,
      limit: 2,
      offset: 6,
    });
    assert.equal((partial.structuredContent as any).books.length, 1);
    // All seven books mention Robotics in their body, but an English title match
    // must lead a Korean query when the caller provides its translation.
    assert.equal((await change(ids[5], 'rename', {name:'Robotics 입문.epub'})).status, 204);
    const translated = await call('compare_documents', {...args,topic:'로봇공학',topicAliases:['Robotics'],limit:3});
    assert.equal((translated.structuredContent as any).totalCandidates,7);
    assert.deepEqual((translated.structuredContent as any).books.map((book:any)=>book.matchedIn),['title','toc','body']);
    assert.equal((translated.structuredContent as any).books[0].fileId,ids[5]);
    assert.ok(data.books.every((book:any)=>new URL(book.previewUrl).searchParams.get('read')==='1'));
    const selected = await call('compare_documents', {
      question: args.question,
      fileIds: [ids[0], ids[6]],
    });
    assert.equal((selected.structuredContent as any).totalCandidates, 2);
    const compact = { ...args, question: args.question + ' 빠른 비교', responseMode:'compact' };
    const catalogBook = await call('compare_documents', {
      ...args, question: args.question + ' 도서 개요', fileIds: [ids[6]], limit: 1,
    });
    const [catalogEntry] = (catalogBook.structuredContent as typeof data).books;
    assert.deepEqual(catalogEntry.topics, ['AI']);
    assert.equal(catalogEntry.summary.coverage, 'sampled');
    const summaryLocation = new URL(catalogEntry.summary.previewUrl);
    const startAt = Number(summaryLocation.searchParams.get('offset'));
    const excerptLength = Number(summaryLocation.searchParams.get('length'));
    const source = await readTool('read_file_text', {
      fileId: ids[6], offset: Number(summaryLocation.searchParams.get('segment')), limit: 1,
    });
    assert.equal(Array.from(source.segments[0].text)
      .slice(startAt, startAt + excerptLength).join(''), catalogEntry.summary.text);
    const callsBeforeCompact = embedCalls;
    const firstCompact = await call('compare_documents',compact);
    assert.ok(!firstCompact.isError);
    const compactResult = firstCompact.structuredContent as typeof data;
    assert.equal(embedCalls-callsBeforeCompact,1);
    assert.ok(Buffer.byteLength(JSON.stringify(firstCompact)) <= 5000);
    assert.ok(compactResult.books.length>0);
    assert.ok(compactResult.books.every((book:any)=>book.evidence.length===1&&!book.toc&&!book.coverUrl));
    const visibleText = (firstCompact.content[0] as {text:string}).text;
    for (const book of compactResult.books) {
      assert.match(book.name, /\.(pdf|epub)$/i);
      assert.ok(visibleText.includes(book.evidence[0].previewUrl));
      assert.equal(new URL(book.evidence[0].previewUrl).searchParams.get('length'),
        String(Array.from(book.evidence[0].text).length));
    }
    const compactAgain = await call('compare_documents',compact);
    assert.deepEqual(compactAgain.structuredContent,firstCompact.structuredContent);
    assert.equal(embedCalls-callsBeforeCompact,1);
    const coverBook = (await call('compare_documents',{...compact,limit:1,fileIds:[ids[0]],includeToc:true,includeCover:true,evidencePerBook:2})).structuredContent as typeof data;
    assert.ok(coverBook.books[0].toc.length>0 && coverBook.books[0].hasCover);
    assert.equal(coverBook.books[0].evidence.length,2);
    const coverPath = new URL(coverBook.books[0].coverUrl).pathname.slice(5)+'?revision='+coverBook.books[0].revision;
    assert.equal((await request(coverPath,member)).status,200);
    assert.equal((await request(coverPath.replace(/revision=\d+/,'revision=2147483647'),member)).status,404);
    const { stdout: benchmarkOutput } = await promisify(execFile)(
      process.execPath,
      ['scripts/benchmark-mcp-compare.mjs'],
      {
        env: { ...process.env, CIBO_BENCH_ORIGIN: mcpEndpoint.origin,
          CIBO_BENCH_TOKEN: issued.token, CIBO_BENCH_MODE: 'compact',
          CIBO_BENCH_REPETITIONS: '1', CIBO_BENCH_VERIFY_CITATIONS: 'true',
          CIBO_BENCH_CITATION_ORIGIN: origin },
      },
    );
    const benchmarkEvents = benchmarkOutput.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(benchmarkEvents.slice(0, 4).map(sample => sample.scenario),
      ['criticism','python','ai','absent']);
    assert.ok(benchmarkEvents.slice(0, 4).every(sample =>
      sample.id.startsWith('bench-') && sample.bytes > 0 && sample.bytes <= 5000));
    assert.equal(benchmarkEvents.at(-1).failures, 0);
    assert.equal(benchmarkEvents.at(-1).complete, false);
    assert.equal(benchmarkEvents.at(-1).citationFailures, 0);
    assert.ok(benchmarkEvents.at(-1).checkedCitations > 0);
    const wrongFolder = await call('compare_documents', {
      ...args,
      folderId: child,
      fileIds: ids,
    });
    assert.equal((wrongFolder.structuredContent as any).totalCandidates, 0);
    // The history book has no literal topic in its name, outline or text.
    // Two independent sections support it. One isolated hit does not qualify.
    await db.query('UPDATE doc_sctn_idx SET emb_vctr=ARRAY[-1,0]::real[] WHERE artcl_idntfr=ANY($1::uuid[])',[ids]);
    await db.query('UPDATE doc_sctn_idx SET emb_vctr=ARRAY[1,0]::real[] WHERE artcl_idntfr=$1 OR (artcl_idntfr=$2 AND sctn_sn=0)',[ids[2],ids[4]]);
    const absent = await call('compare_documents',{folderId:shelf,topic:'송진 관리',question:'바이올린 활',responseMode:'compact'});
    assert.equal((absent.structuredContent as typeof data).books.some((book:any)=>book.fileId===ids[4]),false);
    const beforeHistory=embedCalls;
    const history=await call('compare_documents',{folderId:shelf,topic:'역사',question:'역사 관련 서적을 보여줘'});
    const candidates=(history.structuredContent as typeof data).books;
    assert.equal(embedCalls-beforeHistory,1);
    assert.equal(candidates.length,1);
    assert.equal(candidates[0].fileId,ids[2]);
    assert.equal(candidates[0].matchedIn,'semantic');
    assert.ok(candidates[0].evidence.some((hit:{text:string})=>hit.text.includes('5·18')));
    await db.query('UPDATE doc_sctn_idx SET emb_vctr=ARRAY[-1,0]::real[] WHERE artcl_idntfr=ANY($1::uuid[])',[ids]);
    const noResults=await call('compare_documents',{folderId:shelf,topic:'바이올린 송진',question:'해당 서적을 찾습니다',responseMode:'compact'});
    assert.deepEqual((noResults.structuredContent as typeof data).books,[]);
    await grant('active', 'editor', false);
    await assert.rejects(call('get_comparison_covers', { items }), /403|Forbidden/);
    await assert.rejects(call('compare_documents', args), /403|Forbidden/);
    await grant('suspended', 'editor', true);
    await assert.rejects(call('get_comparison_covers', { items }), /403|Forbidden/);
    await grant('active', 'editor', true);
    const resource = await client.readResource({
      uri: 'ui://cibo-drive/book-comparison-v1.html',
    });
    const widget = resource.contents[0].text as string;
    const browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
    });
    try {
      const page = await browser.newPage({locale:'ko-KR'});
      let corruptCover = false;
      await page.exposeFunction(
        'getCards',
        async (args: Record<string, unknown>) => {
          const response = await call('get_comparison_covers', args);
          if (corruptCover && Object.hasOwn(response._meta?.covers ?? {}, ids[0]))
            (response._meta.covers as Record<string, string>)[ids[0]] =
              'invalid-image';
          return response;
        },
      );
      await page.setContent('<main></main>');
      await page.evaluate(
        ({ widget, result }) => {
          const frame = document.createElement('iframe');
          window.addEventListener('message', async (event) => {
            const msg = event.data;
            const host = frame.contentWindow!;
            if (msg.method === 'ui/initialize')
              host.postMessage(
                {
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { hostCapabilities: {} },
                },
                '*',
              );
            if (msg.method === 'ui/notifications/initialized')
              host.postMessage(
                {
                  jsonrpc: '2.0',
                  method: 'ui/notifications/tool-result',
                  params: result,
                },
                '*',
              );
            if (msg.method === 'tools/call') {
              const data = await (window as any).getCards(msg.params.arguments);
              host.postMessage(
                { jsonrpc: '2.0', id: msg.id, result: data },
                '*',
              );
            }
          });
          frame.srcdoc = widget;
          document.body.append(frame);
        },
        { widget, result },
      );
      const cards = page.frameLocator('iframe');
      await cards.getByRole('heading', { name: pdfName }).waitFor();
      await cards.locator('article img').nth(5).waitFor();
      assert.equal(await cards.locator('article').count(), 7);
      assert.equal(await cards.locator('article img').count(), 6);
      assert.equal(await cards.getByRole('link').count(), 7);
      assert.equal(await cards.locator('article h2 a').count(),7);
      assert.ok(await cards.locator('summary').first().evaluate(el=>el.getBoundingClientRect().height>=44));
      await cards.getByText('목차 보기',{exact:true}).first().click();
      const firstToc = cards.locator('details[open] a').first();
      assert.equal(new URL((await firstToc.getAttribute('href'))!).searchParams.get('read'),'1');
      await cards.getByText('근거 보기',{exact:true}).first().click();
      assert.ok(await cards.getByRole('link',{name:/원문 열기/}).count()>0);
      corruptCover = true;
      await page.evaluate(
        (result) =>
          document
            .querySelector('iframe')!
            .contentWindow!.postMessage(
              {
                jsonrpc: '2.0',
                method: 'ui/notifications/tool-result',
                params: result,
              },
              '*',
            ),
        result,
      );
      await cards
        .locator('article')
        .filter({has:cards.locator('a[href*="'+ids[0]+'"]')})
        .getByText('EPUB', { exact: true })
        .waitFor();
      corruptCover = false;
      const compactCards = (includeCover: boolean) => call('compare_documents', {
        question: args.question, fileIds: [ids[0]], responseMode: 'compact', includeCover,
      });
      const showCards = async (payload: typeof result) => page.evaluate(
        data => document.querySelector('iframe')!.contentWindow!.postMessage(
          { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: data }, '*',
        ), payload,
      );
      const withCover = await compactCards(true);
      await showCards(withCover);
      await cards.locator('article img').first().waitFor();
      assert.equal(await cards.locator('article').count(), 1);
      await cards.getByText('근거 보기',{exact:true}).click();
      const citation = await cards.getByRole('link',{name:/원문 열기/}).getAttribute('href');
      assert.equal(new URL(citation!).searchParams.get('file'),ids[0]);
      const withoutCover = await compactCards(false);
      await showCards(withoutCover);
      await cards.getByText('EPUB',{exact:true}).waitFor();
      assert.equal(await cards.locator('article img').count(), 0);
      assert.equal((await change(shelf, 'trash')).status, 204);
      await showCards(withCover);
      await cards.getByText('표시할 도서가 없습니다.').waitFor();
      assert.equal(await cards.getByRole('heading').count(), 0);
    } finally {
      await browser.close();
    }
    const hidden = await call('compare_documents', args);
    assert.equal((hidden.structuredContent as any).totalCandidates, 0);
    assert.deepEqual(
      (await call('get_comparison_covers', { items }))._meta!.covers,
      {},
    );
  }
  const catalogFolder = (await (await post('folders', member, { parent: root, name: '분류 시험' })).json()).id;
  const workFile = async (name: string, body: string) => {
    const response = await request('files?' + new URLSearchParams({ parent: catalogFolder, name }), member, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
  };
  const statement = '장애가 발생하면 백업 원본에서 교육 서비스의 데이터를 30분 안에 복구합니다.';
  const proposal = await workFile('교육 서비스 제안서.md', statement);
  const design = await workFile('교육 API 설계서.txt', '교육 서비스 API의 백업 복구 인터페이스와 운영 정책을 설계합니다.');
  while (await extractOne()) {}
  while (await catalogNext(db)) {}
  const path = 'files/' + proposal + '/catalog';
  const catalog = await (await request(path, member)).json();
  assert.equal(catalog.type, 'proposal');
  assert.equal(catalog.ready, true);
  assert.ok(catalog.topics.includes('백업·복구'));
  assert.equal(catalog.extracts[0].text, statement);
  assert.equal(new URL(catalog.extracts[0].previewUrl).searchParams.get('length'), String(Array.from(statement).length));
  const metadata = { documentType: 'proposal', project: '교육 서비스' };
  assert.equal((await post(path, member, metadata)).status, 403);
  assert.equal((await post('admin/accounts/' + activated.id, master, {status:'active',role:'admin',access:true})).status, 204);
  assert.equal((await post(path, master, metadata)).status, 204);
  assert.equal((await request('files/' + design + '/catalog', member).then(response=>response.json())).type, 'design');
  while (await indexNext(db, provider)) {}
  const webResults = await post('search/passages', member, {
    question: '백업 복구 목표', documentType: 'proposal', project: '교육 서비스',
  });
  assert.equal(webResults.status, 200);
  assert.deepEqual((await webResults.json()).results.map((item: {fileId:string})=>item.fileId), [proposal]);
  const none = await post('search/passages', member, {
    question: '백업 복구 목표', documentType: 'development', project: '교육 서비스',
  });
  assert.deepEqual((await none.json()).results, []);
  const beforeWorkCompare = embedCalls;
  const matching = await call('compare_documents', {
    folderId: catalogFolder, documentType: 'proposal', project: '교육 서비스',
    question: '백업 복구 목표', responseMode: 'compact',
  });
  assert.ok(!matching.isError, JSON.stringify(matching.content));
  if (!env.CIBO_TEST_EMBED_URL) assert.equal(embedCalls - beforeWorkCompare, 1);
  const resultBooks = (matching.structuredContent as any).books;
  assert.deepEqual(resultBooks.map((item: any)=>item.fileId), [proposal]);
  assert.equal(resultBooks[0].summary.text, statement);
  assert.ok(Buffer.byteLength(JSON.stringify(matching)) <= 5000);
  const development = await call('compare_documents', {
    folderId: catalogFolder, documentType: 'development', question: '복구 인터페이스',
  });
  assert.ok(!development.isError, JSON.stringify(development.content));
  assert.deepEqual((development.structuredContent as any).books.map((item: any)=>item.fileId), [design]);
  const typePath = 'admin/document-types';
  const typeRule = {name:'복구 기준서',description:'운영 복구 방침',terms:['교육 서비스'],active:true};
  assert.equal((await post(typePath, member, typeRule)).status, 403);
  const createdType = await post(typePath, master, typeRule);
  assert.equal(createdType.status, 201);
  const {id:typeId} = await createdType.json();
  assert.equal((await post(typePath, master, typeRule)).status, 409);
  assert.equal((await post(typePath+'/'+typeId, master, {...typeRule,name:'서비스 복구 기준서'})).status, 200);
  const typeDefinitions = await (await request('document-types',member)).json();
  assert.equal(typeDefinitions.find((type: {id:string})=>type.id===typeId).name,'서비스 복구 기준서');

  const refreshCatalog = 'admin/catalog/reprocess';
  assert.equal((await post(refreshCatalog,member,{fileIds:[proposal]})).status,403);
  assert.equal((await post(refreshCatalog,master,{fileIds:[catalogFolder]})).status,404);
  const designPath = 'files/'+design+'/catalog';
  const designBefore = await (await request(designPath,member)).json();
  const former = await (await request(path,member)).json();
  for (let i=0;i<2;i++) {
    const requested = await post(refreshCatalog,master,{fileIds:[proposal,proposal]});
    assert.equal(requested.status,202);
    assert.deepEqual(await requested.json(),{queued:[proposal],unavailable:[]});
  }
  assert.equal((await (await request(path,member)).json()).queued,true);
  const refreshStatus = 'admin/catalog/reprocess?ids='+proposal;
  assert.equal((await request(refreshStatus,member)).status,403);
  assert.deepEqual(await (await request(refreshStatus,master)).json(),{pending:1,failed:0,completed:0,unavailable:0});
  assert.equal(await catalogNext(db),true);
  assert.equal(await catalogNext(db),false);
  const revised = await (await request(path,member)).json();
  assert.equal(revised.type,'proposal');
  assert.equal(revised.manualType,'proposal');
  assert.equal(revised.revision,former.revision);
  assert.equal(revised.queued,false);
  assert.deepEqual(await (await request(refreshStatus,master)).json(),{pending:0,failed:0,completed:1,unavailable:0});
  assert.deepEqual(revised.extracts,former.extracts);
  assert.ok(revised.keywords.includes('교육 서비스'));
  assert.deepEqual(await (await request(designPath,member)).json(),designBefore);
  const automatic = await workFile('교육 서비스.txt','교육 서비스의 백업 복구 목표를 정리합니다.');
  while (await extractOne()) {}
  while (await catalogNext(db)) {}
  assert.equal((await (await request('files/'+automatic+'/catalog',member)).json()).type,typeId);
  const keyword = ' 교육 서비스 '.normalize('NFD');
  const webFiles = await request('search?'+new URLSearchParams({keyword,cards:'1'}),member);
  assert.equal(webFiles.status,200);
  const foundIds = (await webFiles.json()).map((file:{id:string})=>file.id).sort();
  assert.deepEqual(foundIds,[proposal,automatic].sort());
  const countIn = async (folderId:string) => {
    const response = await request('keywords?'+new URLSearchParams({folderId}),member);
    assert.equal(response.status,200);
    return (await response.json()).find((row:{key:string})=>row.key==='교육 서비스')?.count ?? 0;
  };
  assert.equal(await countIn(catalogFolder),2);
  assert.equal(await countIn(child),0);
  const scopedSearch = async (folderId:string) => {
    const response = await request('search?'+new URLSearchParams({q:'교육 서비스',folderId,cards:'1',folders:'1'}),member);
    assert.equal(response.status,200);
    return await response.json();
  };
  assert.deepEqual((await scopedSearch(catalogFolder)).map((file:{id:string})=>file.id).sort(),foundIds);
  assert.deepEqual(await scopedSearch(child),[]);
  const folderMatch = await request('search?'+new URLSearchParams({q:'분류 시험',folderId:root,cards:'1',folders:'1'}),member);
  const [matchedFolder] = await folderMatch.json();
  assert.equal(matchedFolder.id,catalogFolder);
  assert.equal(matchedFolder.folder,true);
  assert.equal(matchedFolder.file_count,3);
  assert.deepEqual(matchedFolder.ancestor_ids,[root]);
  const byKeyword = await call('search_files',{keyword,folderId:catalogFolder});
  assert.ok(!byKeyword.isError,JSON.stringify(byKeyword.content));
  assert.deepEqual((byKeyword.structuredContent as any).entries.map((file:{id:string})=>file.id).sort(),foundIds);
  const query = {question:'백업 복구 목표',keyword,documentType:'proposal'};
  const webEvidence = await post('search/passages',member,query);
  assert.equal(webEvidence.status,200);
  const {results:webHits} = await webEvidence.json();
  assert.deepEqual(webHits.map((item:{fileId:string})=>item.fileId),[proposal]);
  const mcpEvidence = await call('search_passages',query);
  assert.ok(!mcpEvidence.isError,JSON.stringify(mcpEvidence.content));
  assert.deepEqual((mcpEvidence.structuredContent as any).results.map((item:{fileId:string})=>item.fileId),[proposal]);
  const keywordCompare = await call('compare_documents',{...query,folderId:catalogFolder});
  assert.ok(!keywordCompare.isError,JSON.stringify(keywordCompare.content));
  assert.deepEqual((keywordCompare.structuredContent as any).books.map((item:{fileId:string})=>item.fileId),[proposal]);
  assert.equal((await post(typePath+'/'+typeId,master,{...typeRule,active:false})).status,200);
  assert.equal((await (await request('files/'+automatic+'/catalog',member)).json()).type,typeId);
  const afterArchive = await workFile('교육 서비스 확인.txt','교육 서비스의 정기 복구 절차를 확인합니다.');
  while (await extractOne()) {}
  while (await catalogNext(db)) {}
  assert.equal((await (await request('files/'+afterArchive+'/catalog',member)).json()).type,'unclassified');
  const failingDocument = await workFile('분류 복구 시험.txt','정상 본문을 복원해 재처리합니다.');
  const unavailable = await post(refreshCatalog,master,{fileIds:[failingDocument]});
  assert.deepEqual(await unavailable.json(),{queued:[],unavailable:[failingDocument]});
  await db.query("UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list='[{}]' WHERE artcl_idntfr=$1",[failingDocument]);
  assert.equal(await catalogNext(db),true);
  const failingPath = 'files/'+failingDocument+'/catalog';
  const failure = await (await request(failingPath,member)).json();
  assert.equal(failure.queued,false);
  assert.ok(failure.catalogError);
  assert.equal(await catalogNext(db),false,'failed catalog jobs wait for an operator retry');
  const retry = await post(refreshCatalog,master,{fileIds:[failingDocument]});
  assert.deepEqual(await retry.json(),{queued:[failingDocument],unavailable:[]});
  assert.equal(await catalogNext(db),true);
  assert.ok((await (await request(failingPath,member)).json()).catalogError);
  await db.query('UPDATE doc_artcl_txt SET src_sctn_list=$2 WHERE artcl_idntfr=$1',[
    failingDocument,JSON.stringify([{unit:'line',start:1,end:1,text:'정상 본문을 복원해 재처리합니다.'}]),
  ]);
  assert.equal(await catalogNext(db),true);
  assert.equal((await (await request(failingPath,member)).json()).catalogError,null);
  assert.equal((await change(proposal, 'trash')).status, 204);
  assert.equal(await countIn(catalogFolder),1);
  assert.equal((await request(path, member)).status, 404);
  assert.deepEqual((await (await post('search/passages',member,query)).json()).results,[]);
  const afterTrash = await call('search_files',{keyword,folderId:catalogFolder});
  assert.ok(!(afterTrash.structuredContent as any).entries.some((item:{id:string})=>item.id===proposal));
  const historical = await workFile('한국의 역사 안내.txt','한국 역사 자료에서 시대 변화를 확인합니다.');
  const unrelated = await workFile('AI Engineering Legacy.txt','The AI agent uses conversation history and commit history.');
  while (await extractOne()) {}
  while (await catalogNext(db)) {}
  await db.query(`UPDATE doc_artcl_txt SET catalog_json=(catalog_json-'browseTopics')
    || '{"topics":["역사"],"keywords":["역사","of"],"keywordKeys":["역사","of"]}'::jsonb
    WHERE artcl_idntfr=ANY($1::uuid[])`,[[historical,unrelated]]);
  const topicScope = new URLSearchParams({folderId:catalogFolder,topics:'1'});
  const browserTopics = await (await request('keywords?'+topicScope,member)).json();
  assert.equal(browserTopics.find((item:{key:string})=>item.key==='역사')?.count,1);
  assert.ok(!browserTopics.some((item:{key:string})=>item.key==='of'));
  const relevant = await (await request('search?'+new URLSearchParams({
    folderId:catalogFolder,cards:'1',topics:'1',keyword:'역사',
  }),member)).json();
  assert.deepEqual(relevant.map((item:{id:string})=>item.id),[historical]);
  const rawMatches = await (await request('search?'+new URLSearchParams({folderId:catalogFolder,keyword:'역사'}),member)).json();
  assert.deepEqual(rawMatches.map((item:{id:string})=>item.id).sort(),[historical,unrelated].sort());

  const clusterNotes = 'API 응답은 수정 요청을 처리한 뒤 상태와 오류 코드를 반환합니다.\n\nAPI 요청의 유효성을 확인하고 잘못된 요청에는 검증 오류를 반환합니다.';
  const annotated = await workFile('합성 호출 정책.md',clusterNotes);
  const phases: string[] = [];
  const topicModel = catalogTopicModel({CIBO_TOPIC_URL:'https://fixture-topic.invalid/v1/chat/completions',
    CIBO_TOPIC_MODEL:'fixture-topic',CIBO_TOPIC_INPUT_USD_PER_MILLION:'1',CIBO_TOPIC_OUTPUT_USD_PER_MILLION:'3'},
  async (_input,init)=>{
    const payload=JSON.parse(String(init?.body));
    const phase=payload.response_format.json_schema.name;
    phases.push(phase);
    const input=JSON.parse(payload.messages[1].content);
    const content=phase==='topic_generation'
      ? {topics:[{label:'API',evidence:input.passages.map((row:{segment:number;text:string})=>({segment:row.segment,quote:row.text}))}]}
      : {accepted:['API']};
    return Response.json({model:'fixture-topic',choices:[{message:{content:JSON.stringify(content)}}],
      usage:{prompt_tokens:80,completion_tokens:20,total_tokens:100}});
  })!;
  while (await extractOne()) {}
  while (await catalogNext(db,topicModel)) {}
  assert.deepEqual(phases,[],'automatic ingestion does not send documents to the topic model');
  assert.equal((await post('admin/catalog/reprocess',master,{fileIds:[annotated]})).status,202);
  assert.equal(await catalogNext(db,topicModel),true);
  assert.deepEqual(phases,['topic_generation','topic_verification']);
  const annotatedData=await (await request('files/'+annotated+'/catalog',member)).json();
  assert.deepEqual(annotatedData.keywords,['API']);
  assert.equal(annotatedData.topicModelOutcome,'verified');
  assert.deepEqual(
    annotatedData.topicEvidence[0].evidence.map((hit:{start:number})=>hit.start),[1,3],
  );
  for (const hit of annotatedData.topicEvidence[0].evidence) {
    const link=new URL(hit.previewUrl);
    assert.equal(link.searchParams.get('file'),annotated);
    assert.equal(link.searchParams.get('segment'),String(hit.segment));
  }
  const topicMatches=await (await request('search?'+new URLSearchParams({
    folderId:catalogFolder,cards:'1',topics:'1',keyword:'API',
  }),member)).json();
  assert.ok(topicMatches.some((file:{id:string})=>file.id===annotated));
  for (const [id,topics,detail,vector] of [
    [historical,['연관성 기준'],['연관성 기준','공통 주제'],[0,1]],
    [unrelated,['의미 근접'],['의미 근접'],[Math.sqrt(1-.781**2),.781]],
  ] as const) {
    await db.query(`UPDATE doc_artcl_txt SET catalog_json=jsonb_set(jsonb_set(catalog_json,'{browseTopics}',$2::jsonb),'{topics}',$3::jsonb),
        idx_stts_cd='ready',idx_mdl_nm=$4 WHERE artcl_idntfr=$1`,[id,JSON.stringify(topics),JSON.stringify(detail),provider.model]);
    await db.query(`INSERT INTO doc_sctn_idx(artcl_idntfr,sctn_sn,emb_vctr) VALUES ($1,0,$2::real[])
      ON CONFLICT (artcl_idntfr,sctn_sn) DO UPDATE SET emb_vctr=excluded.emb_vctr`,[id,vector]);
  }
  const relationPath='keywords/relations?'+new URLSearchParams({folderId:catalogFolder,keyword:'연관성 기준'});
  assert.equal((await request(relationPath)).status,401);
  const relationResponse=await request(relationPath,member);
  assert.equal(relationResponse.status,200);
  const related=await relationResponse.json();
  assert.equal(related.center.count,1);
  const jointlyTagged=related.related.find((item:{label:string})=>item.label==='공통 주제');
  assert.equal(jointlyTagged?.shared,1);
  assert.equal(jointlyTagged?.co,1);
  assert.ok(Math.abs(jointlyTagged?.weight-1)<1e-9);
  const semantic=related.related.find((item:{label:string})=>item.label==='의미 근접');
  assert.equal(semantic?.shared,0,JSON.stringify(related));
  assert.ok(Math.abs(semantic?.weight-.2343)<1e-6);
  const pairPath='search?'+new URLSearchParams({
    folderId:catalogFolder,cards:'1',topics:'1',keyword:'연관성 기준',related:'공통 주제',
  });
  const pairResponse=await request(pairPath,member);
  assert.equal(pairResponse.status,200);
  assert.deepEqual((await pairResponse.json()).map((item:{id:string})=>item.id),[historical]);
  assert.equal((await change(unrelated,'trash')).status,204);
  assert.ok(!(await (await request(relationPath,member)).json()).related.some((item:{label:string})=>item.label==='의미 근접'));
  assert.equal((await change(historical,'trash')).status,204);
  assert.equal((await (await request(relationPath,member)).json()).center,null);
  assert.deepEqual(await (await request(pairPath,member)).json(),[]);
  const legacyRelation = await workFile('AI Engineering 사례.txt',
    'REST API design requires a stable contract and clear error codes.\nREST API requests use JSON and validate the operation.');
  while (await extractOne()) {}
  while (await catalogNext(db)) {}
  const legacyExtracts=[
    {unit:'line',start:1,text:'REST API design requires a stable contract and clear error codes.'},
    {unit:'line',start:4,text:'REST API requests use JSON and validate the operation.'},
  ];
  await db.query(`UPDATE doc_artcl_txt SET catalog_json=(catalog_json-'browseTopics')
    || jsonb_build_object('topics','["AI","API","역사"]'::jsonb,'extracts',$2::jsonb)
    WHERE artcl_idntfr=$1`,[legacyRelation,JSON.stringify(legacyExtracts)]);
  const legacyScope=new URLSearchParams({folderId:catalogFolder,keyword:'AI 엔지니어링'});
  const legacyTopics=await (await request('keywords/relations?'+legacyScope,member)).json();
  assert.equal(legacyTopics.related.find((topic:{label:string})=>topic.label==='API')?.shared,1);
  assert.ok(!legacyTopics.related.some((topic:{label:string;shared:number})=>topic.label==='AI' || (topic.label==='역사' && topic.shared>0)));
  const legacyPair='search?'+new URLSearchParams({...Object.fromEntries(legacyScope),cards:'1',topics:'1',related:'API'});
  assert.deepEqual((await (await request(legacyPair,member)).json()).map((file:{id:string})=>file.id),[legacyRelation]);
  assert.equal((await change(legacyRelation,'trash')).status,204);

  const catalogueFixture = async (name: string, text: string, automatic = false) => {
    const id = await workFile(name,text);
    const part = {unit:'page',start:1,end:1,text};
    await db.query(`UPDATE doc_artcl_txt SET prcs_stts_cd='ready', src_sctn_list=$2, catalog_auto_yn=$3
      WHERE artcl_idntfr=$1`,[id, JSON.stringify([part]),automatic]);
    return id;
  };
  const epubBatch = await catalogueFixture('서지 배치 시험.epub','지은이 박병철\n펴낸곳 살림출판사\nISBN 978-89-522-2808-6 (e-pub)');
  const pdfBatch = await catalogueFixture('서지 배치 시험.pdf','지은이 박병철\n펴낸곳 살림출판사\nISBN 978-89-522-2809-3 (PDF)');
  const evidenceParts = [
    {unit:'chapter',start:1,end:1,chapterTitle:'판권',text:'ISBN 978-89-522-2808-6 (e-pub)'},
    {unit:'chapter',start:2,end:2,text:'러셀과 화이트헤드는 수학 원리를 함께 썼다.'},
    {unit:'chapter',start:3,end:3,text:'수학 원리의 저술은 논리학의 발전에 영향을 주었다.'},
  ];
  for (const label of ['암흑 물질','핵융합','열역학']) {
    const start = evidenceParts.length + 1;
    evidenceParts.push({unit:'chapter',start,end:start,chapterTitle:label,text:label+' 개념을 설명하는 확인 가능한 본문 문장입니다.'});
  }
  await db.query('UPDATE doc_artcl_txt SET src_sctn_list=$2 WHERE artcl_idntfr=$1',[epubBatch,JSON.stringify(evidenceParts)]);
  const candidatePath = 'admin/catalog/bibliography-candidates';
  const candidates = async (format: string) => {
    const response = await request(candidatePath + '?format=' + format + '&limit=30', master);
    assert.equal(response.status,200);
    return (await response.json()).candidates.map((candidate:{id:string})=>candidate.id);
  };
  assert.equal((await request(candidatePath + '?format=epub', member)).status,403);
  assert.equal((await request(candidatePath + '?format=epub&limit=31', master)).status,400);
  assert.equal((await request(candidatePath + '?format=docx', master)).status,400);
  assert.ok((await candidates('epub')).includes(epubBatch));
  assert.ok(!(await candidates('epub')).includes(pdfBatch));
  assert.ok((await candidates('pdf')).includes(pdfBatch));
  const one = await request(candidatePath + '?format=epub&limit=1', master);
  assert.equal((await one.json()).candidates.length,1);
  const batch = await post(refreshCatalog,master,{fileIds:[epubBatch,pdfBatch]});
  assert.equal(batch.status,202);
  assert.deepEqual(new Set((await batch.json()).queued),new Set([epubBatch,pdfBatch]));
  assert.ok(!(await candidates('epub')).includes(epubBatch));
  const newlyUploaded = await catalogueFixture('신규 문서 우선 처리.md','이 문서는 신규 자료입니다.',true);
  assert.equal(await catalogNext(db),true);
  const catalogFor = async (id:string) => (await (await request('files/'+id+'/catalog',master)).json());
  assert.equal((await catalogFor(newlyUploaded)).ready,true);
  assert.equal((await catalogFor(epubBatch)).queued,true);
  assert.equal((await catalogFor(pdfBatch)).queued,true);
  while (await catalogNext(db)) {}
  const epubCatalog = await catalogFor(epubBatch);
  assert.equal(epubCatalog.bibliography.isbn,'9788952228086');
  const beforeExplanation = embedCalls;
  const explanation = await readTool('search_passages',{question:'Cibo Drive 암흑물질에 대한 내용을 확인해서 알려줘.'});
  assert.equal(explanation.results[0].fileId,epubBatch);
  assert.match(explanation.results[0].text,/확인 가능한 본문/u);
  assert.equal(new URL(explanation.results[0].previewUrl).searchParams.get('segment'),'3');
  assert.equal(embedCalls,beforeExplanation);
  const {rows:[{space:conceptSpace}]} = await db.query('SELECT doc_space_idntfr AS space FROM doc_artcl WHERE artcl_idntfr=$1',[epubBatch]);
  for (const kind of ['mcp','web'] as const) {
    const revoked = await searchPassages(db,provider!,origin,conceptSpace,{kind,hash:'revoked'},'암흑물질',3);
    assert.deepEqual(revoked.results,[]);
  }
  const mcpBook = await readTool('get_file_metadata',{fileId:epubBatch});
  assert.equal(mcpBook.bibliography.isbn,'9788952228086');
  assert.equal(mcpBook.bibliography.isbnSource,'imprint');
  assert.equal(new URL(mcpBook.bibliography.previewUrl).searchParams.get('file'),epubBatch);

  assert.equal(epubCatalog.topicEvidence.find((entry:{label:string})=>entry.label==='수학 원리').evidence.length,2);
  const conceptQuery = 'search?' + new URLSearchParams({folderId:catalogFolder,cards:'1',topics:'1',keyword:'수학 원리'});
  const conceptFiles = await (await request(conceptQuery,member)).json();
  assert.deepEqual(conceptFiles.map((file:{id:string})=>file.id),[epubBatch]);
  assert.equal((await catalogFor(pdfBatch)).bibliography.isbn,'9788952228093');
  assert.ok(!(await candidates('epub')).includes(epubBatch));
  assert.ok(!(await candidates('pdf')).includes(pdfBatch));
  const isbnSettings = 'admin/indexing/isbn-enrichment';
  assert.equal((await (await request('admin/indexing',master)).json()).isbnEnrichment,true);
  assert.equal((await post(isbnSettings,member,{enabled:false})).status,403);
  assert.equal((await post(isbnSettings,master,{enabled:'false'})).status,400);
  let isbnRequests = 0;
  for (const enabled of [false,true]) {
    assert.equal((await post(isbnSettings,master,{enabled})).status,200);
    assert.equal((await (await request('admin/indexing',master)).json()).isbnEnrichment,enabled);
    await post(refreshCatalog,master,{fileIds:[epubBatch]});
    await catalogNext(db,undefined,undefined,undefined,async isbn=>{
      isbnRequests++;
      return {isbn,provider:'Open Library',title:'서지 배치 시험',author:null,publisher:'시험 출판사',
        subjects:['화이트헤드','원문에 없는 주제'],url:'https://openlibrary.org/isbn/'+isbn};
    });
    assert.equal(isbnRequests,Number(enabled));
    const updated = await catalogFor(epubBatch);
    assert.equal(updated.keywords.includes('화이트헤드'),enabled);
    assert.equal(updated.keywords.includes('원문에 없는 주제'),false);
    assert.equal(updated.bibliography.external?.publisher,enabled?'시험 출판사':undefined);
  }
  // The filename deliberately omits the Korean title, so this hit requires a catalog alias.
  const scanned = await catalogueFixture('scan-2012.pdf','표제지');
  const scans = [
    {unit:'page',start:1,end:1,text:'여 수 의 사랑\n한 강\n문 학 과 지성사',documentTitle:'Yŏsu ŭi sarang',author:'Han, Kang, 1970-'},
    {unit:'page',start:2,end:2,text:'초판 1쇄 발행 1995년\n재판 1쇄 발행 2012년\n15841 978-89-320-2280-2 03810\n이 책의 판권은 지은이와 출판사에 있습니다.'},
  ];
  await db.query('UPDATE doc_artcl_txt SET src_sctn_list=$2 WHERE artcl_idntfr=$1',[scanned,JSON.stringify(scans)]);
  await post(refreshCatalog,master,{fileIds:[scanned]});
  const work = {isbn:'9788932022802',provider:'Open Library' as const,title:'여수의 사랑',author:'Han Kang',
    publisher:'문학과지성사',url:'https://openlibrary.org/isbn/9788932022802',subjects:[]};
  await catalogNext(db,undefined,undefined,undefined,async()=>work);
  const details = (await catalogFor(scanned)).bibliography;
  assert.equal(details.title,'Yŏsu ŭi sarang');
  assert.deepEqual(details.titleAliases,[work.title]);
  assert.deepEqual(details.publisherSource,{provider:work.provider,url:work.url});
  assert.equal(details.publisher,work.publisher);
  assert.equal(details.isbn,null);
  assert.deepEqual(details.candidates,[work.isbn]);
  const byAlias = await readTool('search_files',{query:'여수의사랑'});
  assert.ok(byAlias.entries.some((f:{id:string;matched_title_alias:string})=>f.id===scanned && f.matched_title_alias===work.title));
  assert.equal((await change(scanned,'trash')).status,204);
  const cachedEpub = await catalogueFixture('패키지 정보 시험.epub','판권 번호가 없는 전자책 본문');
  const cachedPdf = await catalogueFixture('XMP 정보 시험.pdf','컨테이너 형식을 알 수 없는 판권 없는 본문');
  const bibliographyReads:string[]=[];
  const readBibliography = async (_key:string,_storageId:number,format:'epub'|'pdf') => {
    bibliographyReads.push(format);
    return {publisher:'판본 검증 출판사',isbns:['urn:isbn:9781633436114']};
  };
  for (let i=0;i<2;i++) {
    assert.equal((await post(refreshCatalog,master,{fileIds:[epubBatch,cachedEpub,cachedPdf]})).status,202);
    while (await catalogNext(db,undefined,undefined,readBibliography)) {}
    const epub = (await catalogFor(cachedEpub)).bibliography;
    assert.equal(epub.isbn,'9781633436114');
    assert.equal(epub.isbnSource,'epubMetadata');
    const pdf = (await catalogFor(cachedPdf)).bibliography;
    assert.equal(pdf.isbn,null);
    assert.deepEqual(pdf.candidates,['9781633436114']);
    assert.deepEqual(bibliographyReads.slice().sort(),['epub','pdf']);
  }
  // Older extracts may cache only a publisher. Refresh that package once to discover bare OPF IDs.
  await db.query(`UPDATE doc_artcl_txt SET catalog_json=jsonb_set(catalog_json-'isbnParserVersion',
    '{embeddedBibliography}','{"publisher":"기존 출판사"}') WHERE artcl_idntfr=$1`,[cachedEpub]);
  let packageReads = 0;
  for (let attempt=0;attempt<2;attempt++) {
    assert.equal((await post(refreshCatalog,master,{fileIds:[cachedEpub]})).status,202);
    await catalogNext(db,undefined,undefined,async()=>{
      packageReads++;
      return {publisher:'기존 출판사',isbnCandidates:['9781098175511']};
    });
    const upgraded = (await catalogFor(cachedEpub)).bibliography;
    assert.deepEqual(upgraded.candidates,['9781098175511']);
    assert.equal(upgraded.isbn,null);
  }
  assert.equal(packageReads,1);
  const retryEpub = await catalogueFixture('서지 읽기 재시도.epub','기존에 추출된 원문');
  assert.equal((await post(refreshCatalog,master,{fileIds:[retryEpub]})).status,202);
  assert.equal(await catalogNext(db,undefined,undefined,async()=>{throw new Error('fixture unavailable');}),true);
  const bibliographyFailure = await catalogFor(retryEpub);
  assert.equal(bibliographyFailure.ready,true);
  assert.ok(bibliographyFailure.catalogError);
  assert.equal(bibliographyFailure.extracts[0].text,'기존에 추출된 원문');
  const retryStatus = 'admin/catalog/reprocess?ids='+retryEpub;
  assert.deepEqual(await (await request(retryStatus,master)).json(),{pending:0,failed:1,completed:0,unavailable:0});
  assert.equal((await post(refreshCatalog,master,{fileIds:[retryEpub]})).status,202);
  assert.equal(await catalogNext(db,undefined,undefined,readBibliography),true);
  assert.equal((await catalogFor(retryEpub)).bibliography.isbn,'9781633436114');
  assert.deepEqual(await (await request(retryStatus,master)).json(),{pending:0,failed:0,completed:1,unavailable:0});
  for(const id of [epubBatch,pdfBatch,newlyUploaded,cachedEpub,cachedPdf,retryEpub]) assert.equal((await change(id,'trash')).status,204);



  const {rows:modelUsage}=await db.query(`SELECT usage_type_cd AS purpose, token_cnt::int AS tokens
    FROM embed_use_stats WHERE mdl_nm=$1 ORDER BY usage_type_cd`,['fixture-topic']);
  assert.deepEqual(modelUsage,[{purpose:'topic_generation',tokens:100},{purpose:'topic_verification',tokens:100}]);


  if (!env.CIBO_TEST_EMBED_URL) {
    const goldenId = await workFile('Synthetic evidence.txt', goldenPassages.map(p=>p.text).join('\n'));
    const sources = goldenPassages.map((p,i)=>({unit:'line', start:i+1, end:i+1, text:p.text}));
    await db.query(`UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2,srch_sctn_list=$3 WHERE artcl_idntfr=$1`,
      [goldenId, JSON.stringify(sources), JSON.stringify(sources.map((s,i)=>({...s,segment:i,offset:0})))]);
    await db.query("UPDATE doc_artcl_txt SET idx_stts_cd='ready',idx_mdl_nm=$2 WHERE artcl_idntfr=$1",[goldenId,provider.model]);
    for (const [i,p] of goldenPassages.entries())
      await db.query('INSERT INTO doc_sctn_idx VALUES ($1,$2,$3::real[])',[goldenId,i,p.vector]);
    const meter = t.mock.method(provider, 'embed', async (inputs:string[]) => inputs.map(q =>
      goldenQuestions.find(sample=>sample.question===q)!.vector));
    try {
      for (const sample of goldenQuestions) {
        const args = {fileId:goldenId, question:sample.question, limit:5};
        const {results} = await readTool('search_passages',args);
        const ids = results.map((hit:{segment:number})=>hit.segment);
        const fusion = fusionBaseline(questionTerms(sample.question),sample.vector);
        if (sample.grades.includes(2)) {
          const metrics = qualityMetrics(ids,sample.grades);
          assert.equal(metrics.top1,1);
          assert.equal(metrics.recall,1);
          assert.ok(metrics.ndcg>=0.95);
          t.diagnostic(JSON.stringify({question:sample.question,hybrid:metrics,rrf:qualityMetrics(fusion,sample.grades)}));
          for (const hit of results) {
            const url = new URL(hit.previewUrl);
            assert.equal(url.searchParams.get('file'),goldenId);
            assert.equal(url.searchParams.get('revision') ?? '0','0');
            assert.equal(url.searchParams.get('segment'), String(hit.segment));
            assert.equal(url.searchParams.get('offset'),'0');
            assert.equal(hit.start, hit.segment+1);
            assert.equal(hit.text,sources[hit.segment].text);
            assert.equal(url.searchParams.get('length'),String(Array.from(hit.text).length));
          }
        } else {
          assert.deepEqual(ids,[]);
          t.diagnostic('Unanswerable fixture: zero results');
        }
      }
      const args = {fileId:goldenId, question:goldenQuestions[0].question, limit:5};
      while (await materializeComparisonPassages(db)) {}
      const beforeWarm = meter.mock.callCount();
      assert.ok((await readTool('search_passages',args)).results.length);
      if (env.CIBO_SEARCH_CACHE !== 'false') assert.equal(meter.mock.callCount(),beforeWarm);
      const calibratedModel = 'text-embedding-3-small@1536';
      const calibratedProvider = {
        model: calibratedModel,
        embed: async () => [[1, ...Array<number>(1535).fill(0)]],
      };
      const { rows: [{ space }] } = await db.query(
        'SELECT doc_space_idntfr AS space FROM doc_artcl WHERE artcl_idntfr=$1',
        [goldenId],
      );
      await db.query('UPDATE doc_artcl_txt SET idx_mdl_nm=$2 WHERE artcl_idntfr=$1',
        [goldenId, calibratedModel]);
      await db.query(
        `UPDATE doc_sctn_idx
         SET emb_vctr=ARRAY[0.2,0.98]::real[]||array_fill(0::real,ARRAY[1534])
         WHERE artcl_idntfr=$1`, [goldenId],
      );
      const discover = (fileId?: string, question = 'recovery deadline minutes') => searchPassages(
        db, calibratedProvider, origin, space,
        {kind:'mcp',hash:createHash('sha256').update(issued.token).digest('hex')},
        question, 5, fileId,
      );
      // Low positive cosine and incidental lexical matches are insufficient
      // for discovery. The caller can still search inside a chosen source.
      assert.deepEqual((await discover()).results, []);
      assert.equal((await discover(goldenId)).results[0].segment, 1);
      await db.query(
        `UPDATE doc_sctn_idx
         SET emb_vctr=ARRAY[0.35,0.937]::real[]||array_fill(0::real,ARRAY[1534])
         WHERE artcl_idntfr=$1 AND sctn_sn=1`, [goldenId],
      );
      const supported = await discover();
      assert.deepEqual(supported.results.map(({segment}) => segment), [1]);
      assert.equal(new URL(supported.results[0].previewUrl).searchParams.get('segment'), '1');
      const mixedTopic = 'recovery deadline glacier volcano avalanche penguin nautical';
      assert.deepEqual((await discover(undefined, mixedTopic)).results, []);
      assert.equal((await discover(goldenId, mixedTopic)).results[0].segment, 1);
      const unrelatedCondition = 'recovery deadline restore service glacier volcano';
      assert.deepEqual((await discover(undefined, unrelatedCondition)).results, []);
      assert.deepEqual(
        (await discover(undefined, 'recovery deadline')).results.map(({segment}) => segment),
        [1],
      );
      const detailedQuestion = 'recovery deadline restore service within 37 minutes';
      assert.deepEqual(
        (await discover(undefined, detailedQuestion)).results.map(({segment}) => segment),
        [1],
      );
      await db.query('UPDATE doc_artcl_txt SET idx_mdl_nm=$2 WHERE artcl_idntfr=$1',
        [goldenId, provider.model]);
      for (const [index, passage] of goldenPassages.entries()) {
        await db.query('UPDATE doc_sctn_idx SET emb_vctr=$3 WHERE artcl_idntfr=$1 AND sctn_sn=$2',
          [goldenId, index, passage.vector]);
      }

      await grant('active','editor',false);
      await assert.rejects(call('search_passages',args), /403|Forbidden/);
      assert.equal((await request('files/'+goldenId+'/text',member)).status,403);
      assert.equal((await request('files/'+goldenId+'/preview',member)).status,403);
      await grant('active','editor',true);
      assert.equal((await change(goldenId,'trash')).status,204);
      assert.deepEqual((await readTool('search_passages',args)).results,[]);
      assert.equal((await request('files/'+goldenId+'/preview',member)).status,404);
    } finally { meter.mock.restore(); }
  }
  if (!env.CIBO_TEST_EMBED_URL) {
    const largePdf = await workFile('합성 대용량 운영 매뉴얼.pdf', 'synthetic PDF metadata fixture');
    const answer = 'RAG retrieves fresh policy facts from the document store. 🧭';
    const page = 1177;
    const count = 1800;
    const overview = 'Teams choose RAG versus finetuning, two common approaches described later.';
    const criterion = 'For teams, the answer depends on whether knowledge or behavior needs improvement. Use RAG for fresh knowledge and finetuning for behavior.';
    const sources = Array.from({ length: count }, (_, index) => ({
      unit: 'page', start: index + 1, end: index + 1,
      text: index + 1 === page ? answer : index === 1199 ? overview : index === 1200 ? criterion : Array.from({length:10}, (_, line) =>
        createHash('sha256').update(index + ':' + line).digest('hex')).join(' '),
    }));
    await db.query(
      `UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2,srch_sctn_list=$3
        WHERE artcl_idntfr=$1`,
      [largePdf, JSON.stringify(sources), JSON.stringify(sources.map((source, segment) => ({ ...source, segment, offset: 0 })))],
    );
    await db.query(
      "UPDATE doc_artcl_txt SET idx_stts_cd='ready',idx_mdl_nm=$2 WHERE artcl_idntfr=$1",
      [largePdf, provider.model],
    );
    await db.query(
      "INSERT INTO doc_sctn_idx SELECT $1,n,ARRAY[3,1]::real[] FROM generate_series(0,$2::int-1) n",
      [largePdf, count],
    );
    const question = 'How does RAG retrieve fresh policy facts?';
    const before = performance.now();
    const { results: [hit] } = await readTool('search_passages', { fileId: largePdf, question, limit: 1 });
    t.diagnostic('Synthetic PDF 1800 passages, search took ' + Math.round(performance.now()-before) + 'ms');
    assert.equal(hit.text, answer);
    assert.equal(hit.start, page);
    const link = new URL(hit.previewUrl);
    assert.equal(link.searchParams.get('read'), '1');
    assert.equal(link.searchParams.get('segment'), String(page - 1));
    assert.equal(link.searchParams.get('length'), String(Array.from(answer).length));
    const scoped = await readTool('search_passages', {
      fileId: largePdf, question, range: { unit: 'page', start: page, end: page },
    });
    assert.deepEqual(scoped.results.map((result: { text: string }) => result.text), [answer]);
    const comparison = await readTool('search_passages', {
      fileId: largePdf, question: 'When should teams choose RAG versus finetuning?', limit: 1,
    });
    assert.equal(comparison.results[0].text, criterion);
    assert.equal(comparison.results[0].start, 1201);
    assert.equal(new URL(comparison.results[0].previewUrl).searchParams.get('segment'), '1200');
    const wideModel = 'text-embedding-3-small@256';
    await db.query("UPDATE doc_sctn_idx SET emb_vctr=emb_vctr||array_fill(0::real,ARRAY[254]) WHERE artcl_idntfr=$1", [largePdf]);
    await db.query("UPDATE doc_artcl_txt SET idx_mdl_nm=$2 WHERE artcl_idntfr=$1", [largePdf, wideModel]);
    const {rows:[{space}]} = await db.query('SELECT doc_space_idntfr AS space FROM doc_artcl WHERE artcl_idntfr=$1', [largePdf]);
    let providerCalls = 0;
    const highDimProvider = {model:wideModel,embed:async()=>{
      providerCalls++;
      return [[3, 1, ...Array<number>(254).fill(0)]];
    }};
    const search = (fileId: string | null = largePdf) => searchPassages(
      db, highDimProvider, origin, space,
      {kind:'mcp',hash:createHash('sha256').update(issued.token).digest('hex')},
      'When should teams choose RAG versus finetuning?', 1, fileId ?? undefined,
    );
    while (await materializeComparisonPassages(db)) {}
    const projection = await db.query(`
      SELECT count(*)::int AS total,bool_and(p.dims=256 AND p.prefix=i.emb_vctr[1:128]) AS exact
      FROM doc_sctn_prefix p JOIN doc_sctn_idx i USING(artcl_idntfr,sctn_sn)
      WHERE p.artcl_idntfr=$1`,[largePdf]);
    assert.deepEqual(projection.rows[0], {total:count,exact:true});
    const cold = await search();
    assert.equal(cold.results[0].start, 1201);
    assert.equal(cold.results[0].text, criterion);
    assert.deepEqual(await search(), cold);
    assert.equal(providerCalls, env.CIBO_SEARCH_CACHE === 'false' ? 2 : 1);
    assert.deepEqual(await search(null), cold);
    assert.equal((await change(largePdf, 'trash')).status, 204);
    assert.deepEqual((await search(null)).results, []);
    assert.deepEqual((await search()).results, []);
    assert.deepEqual((await readTool('search_passages', {fileId: largePdf, question})).results, []);
  }
  await grant('active', 'editor', false);
  assert.equal((await request(bookPath + '/chapters', member)).status, 403);
  assert.equal((await request(bookPath + '/thumbnail', member)).status, 403);
  assert.equal(await mcpStatus(headers), 403);
  assert.equal((await request(textUrl, member)).status, 403);
  assert.equal(
    (await request(preview, member, { headers: { Range: 'bytes=0-2' } }))
      .status,
    403,
  );
  assert.equal((await request(preview, '')).status, 401);
  assert.equal((await request(download, member)).status, 403);
  await grant('suspended', 'editor', true);
  assert.equal(await mcpStatus(headers), 403);
  await db.query(
    "UPDATE mcp_acs_tkn SET expry_dt=now()-interval '1 second' WHERE tkn_idntfr=$1",
    [issued.id],
  );
  assert.equal(await mcpStatus(headers), 401);
  assert.equal(
    (await request('mcp-tokens/' + issued.id, member, { method: 'DELETE' }))
      .status,
    204,
  );
  assert.equal(await mcpStatus(headers), 401);
  assert.equal((await request(download, member)).status, 403);
  assert.equal(
    (
      await request('logout', member, {
        method: 'POST',
        headers: { origin: 'https://other.example' },
      })
    ).status,
    403,
  );
  assert.equal((await post('logout', member, {})).status, 204);
  assert.equal((await request('me', member)).status, 401);
});

test('legacy M1 records and relationships survive physical renaming', async () => {
  const { readFile } = await import('node:fs/promises');
  assert.ok(process.env.DATABASE_URL);
  const schema = 'upgrade_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await setup.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    options: '-c search_path=' + schema,
  });
  try {
    await db.query(
      await readFile(
        new URL('../migrations/001-initial.sql', import.meta.url),
        'utf8',
      ),
    );
    const user = randomUUID(),
      file = randomUUID(),
      key = randomUUID();
    await db.query(
      "INSERT INTO accounts VALUES ($1,'https://user_acnt.google.com','subject','a@example.com','active','editor')",
      [user],
    );
    await db.query('INSERT INTO memberships VALUES ($1,1)', [user]);
    await db.query("INSERT INTO sessions VALUES ('digest',$1,now())", [user]);
    await db.query(
      "INSERT INTO entries SELECT $1,1,id,'legacy.txt',$2,$3 FROM entries WHERE parent_id IS NULL",
      [file, key, user],
    );
    await db.query(
      "INSERT INTO changes(actor,action,target) VALUES ($1,'file.upload',$2)",
      [user, file],
    );
    await migrate(db);
    await migrate(db);
    assert.deepEqual(
      (await db.query('SELECT artcl_idntfr,prcs_stts_cd FROM doc_artcl_txt'))
        .rows,
      [{ artcl_idntfr: file, prcs_stts_cd: 'processing' }],
    );
    await db.query(
      "UPDATE doc_artcl_txt SET prcs_stts_cd='ready',src_sctn_list=$2 WHERE artcl_idntfr=$1",
      [file,JSON.stringify([{unit:'line',start:1,end:1,text:'과거 버전에서 저장한 본문'}])],
    );
    assert.equal(await catalogNext(db),false,'migration must not queue older documents');
    const legacyJob = (await db.query(
      'SELECT catalog_req_yn,catalog_auto_yn,catalog_json FROM doc_artcl_txt WHERE artcl_idntfr=$1',[file],
    )).rows[0];
    assert.deepEqual(legacyJob,{catalog_req_yn:false,catalog_auto_yn:false,catalog_json:null});
    const { rows } = await db.query(
      `SELECT a.user_eml_addr, e.s3_objt_key, h.chg_hstry_sn
      FROM user_acnt a JOIN doc_space_acs_authrt m USING(acnt_idntfr)
      JOIN lgn_ssn s USING(acnt_idntfr) JOIN doc_space sp USING(doc_space_idntfr)
      JOIN doc_artcl e ON e.doc_space_idntfr=sp.doc_space_idntfr AND e.creatr_acnt_idntfr=a.acnt_idntfr
      JOIN doc_artcl parent ON e.up_artcl_idntfr=parent.artcl_idntfr
      JOIN chg_hstry h ON h.trgt_idntfr=e.artcl_idntfr AND h.oprtr_acnt_idntfr=a.acnt_idntfr
      WHERE e.artcl_idntfr=$1 AND s.ssn_tkn_sha256='digest' AND a.oidc_issuer='https://accounts.google.com'`,
      [file],
    );
    assert.deepEqual(rows, [
      { user_eml_addr: 'a@example.com', s3_objt_key: key, chg_hstry_sn: '1' },
    ]);
  } finally {
    await db.end();
    await setup.query('DROP SCHEMA ' + schema + ' CASCADE');
    await setup.end();
  }
});
