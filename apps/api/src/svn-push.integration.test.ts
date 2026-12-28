import {commitRequests} from './google-commit-request.js';
import { googleCommits } from './google-commit.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import express from 'express';
import { migrate } from './database.js';
import { objectStorage } from './object-storage.js';
import { svnPush } from './svn-push.js';
import { svnRemote } from './svn-commit.js';
import { svnFolderPull } from './svn-folder-pull.js';
import { sealSecret } from '../../../scripts/recovery/storage.mjs';
import { sha256, createEntry } from './drive-create.js';
import { changeEntry } from './entry-routes.js';
import { transaction } from './drive-db.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';

test('SVN pull, personal commit, revision verification, conflict isolation and no replay', async (t) => {
  const connectionString = process.env.DATABASE_URL!;
  for (const url of [connectionString, process.env.S3_ENDPOINT!])
    assert.ok(['localhost', '127.0.0.1'].includes(new URL(url).hostname));
  process.env.LANG = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const dir = mkdtempSync(tmpdir() + '/cibo-push-'),
    repo = dir + '/repo';
  const pass = randomUUID();
  execFileSync('svnadmin', ['create', repo]);
  writeFileSync(
    repo + '/conf/svnserve.conf',
    '[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\n',
  );
  writeFileSync(repo + '/conf/passwd', '[users]\nwriter = ' + pass + '\nreader = ' + pass + '\n', {
    mode: 0o600,
  });
  const args = [
    '-U',
    pathToFileURL(repo).href,
    '-m',
    'seed',
    'mkdir',
    'team',
    'mkdir',
    'team/sub',
  ];
  for (const name of [
    'edit',
    'remove',
    'rename',
    'move',
    'conflict',
    'stale',
  ]) {
    writeFileSync(dir + '/' + name, name);
    args.push('put', dir + '/' + name, 'team/' + name);
  }
  execFileSync('svnmucc', args);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  await once(probe, 'close');
  const daemon = spawn('svnserve', [
    '-d',
    '--threads',
    '--foreground',
    '--listen-host',
    '127.0.0.1',
    '--listen-port',
    String(port),
    '-r',
    dir,
  ]);
  t.after(() => {
    daemon.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const schema = 'push_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Pool({ connectionString });
  await setup.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({
    connectionString,
    options: '-c search_path=' + schema,
  });
  const storage = objectStorage(process.env, db);
  t.after(async () => {
    try {
      for (const { key } of (
        await db.query(
          'SELECT s3_objt_key AS key FROM doc_artcl WHERE s3_objt_key IS NOT NULL UNION SELECT s3_objt_key FROM doc_artcl_ver',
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
  const env = {
      CIBO_STORAGE_MASTER_KEY: 'ab'.repeat(32),
      CIBO_AI_TRIAL_ROOT: 'pilot',
    },
    address = 'https://example.test/repo';
  async function member(username: string) {
    const id = (
      await db.query(
        "INSERT INTO user_acnt(oidc_issuer,oidc_subject,user_eml_addr,acnt_stts_cd,role_cd) VALUES('test',$1,$2,'active','editor') RETURNING acnt_idntfr AS id",
        [username, username + '@example.test'],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO doc_space_acs_authrt(acnt_idntfr,doc_space_idntfr,team_role_cd) VALUES($1,1,'editor')",
      [id],
    );
    const connection = randomUUID();
    const secret = sealSecret(
      env,
      JSON.stringify(['personal-svn', id, connection, address, username]),
      pass,
    );
    await db.query(
      'INSERT INTO personal_svn_connection(id,account_id,address,username,sealed_password) VALUES($1,$2,$3,$4,$5)',
      [connection, id, address, username, secret],
    );
    return { id, space_id: 1, role: 'editor', connection };
  }
  const owner = await member('reader'),
    actor = await member('writer');
  const root = (
    await db.query(
      'SELECT artcl_idntfr AS id FROM doc_artcl WHERE up_artcl_idntfr IS NULL LIMIT 1',
    )
  ).rows[0].id;
  const settings = {
    db,
    ...storage,
    serverEnv: env,
    origin: 'http://localhost',
    clientId: 'fixture',
    masterSubject: 'owner',
    verify: async () => {
      throw Error();
    },
  };
  const folder = (await createEntry(settings, owner, root, 'team', null)).id;
  await db.query(
    "INSERT INTO svn_folder_policy(folder_id,space_id,connection_id,directory,allow_create,allow_update,allow_delete) VALUES($1,1,$2,'team',true,true,true)",
    [folder, owner.connection],
  );
  const session = 'c'.repeat(64);
  await db.query(
    "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr) VALUES($1,$2,now()+interval '5 minutes',1)",
    [session, owner.id],
  );
  const cat = (p: string) =>
    execFileSync('svn', ['cat', pathToFileURL(repo + '/team/' + p).href]);
  const list = async () =>
    execFileSync('svnlook', ['tree', '--full-paths', repo, 'team'], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const folder = line.endsWith('/'),
          path = line.slice(5).normalize('NFC').replace(/\/$/, '');
        const bytes = folder ? Buffer.alloc(0) : cat(path);
        return { path, folder, etag: sha256(bytes), size: bytes.length };
      });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.user = req.path.startsWith('/pull') || req.get('x-test-owner') === 'yes' ? owner : actor;
    next();
  });
  app.use(
    '/pull',
    svnFolderPull(
      settings,
      () => session,
      () => ({ list, read: async (item) => cat(item.path) }),
    ),
  );
  let lost = true;
  app.use(
    '/push',
    svnPush(settings, (credentials) => {
      const remote = svnRemote(credentials, [], {
        root: 'svn://127.0.0.1:' + port + '/repo/team',
        list,
      });
      return {
        ...remote,
        submit: async (...args) => {
          await remote.submit(...args);
          throw Error('response lost');
        },
        receipt: async (...args) => {
          if (lost) {
            lost = false;
            return undefined;
          }
          return remote.receipt(...args);
        },
      };
    }),
  );
  app.use((e: any, _req: any, res: any, _next: any) =>
    res.status(e.status >= 400 ? e.status : 500).json({ error: e.message }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function post(route: string, body = {}, status = 200) {
    const res = await fetch(url + '/' + route.replace(':id', folder), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = res.status === 204 ? null : await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  const getAccess = async () =>
    (await (await fetch(url + '/push/' + folder)).json()).accounts[0].enabled;
  assert.equal(await getAccess(), false);
  const repoId = execFileSync('svnlook', ['uuid', repo], {
    encoding: 'utf8',
  }).trim();
  await post('push/:id/preview',{connectionId:actor.connection,message:'disabled'},403);
  const pushRights=async (create:boolean,update:boolean,remove:boolean)=>db.query('UPDATE svn_folder_policy SET push_create=$2,push_update=$3,push_delete=$4 WHERE folder_id=$1',[folder,create,update,remove]);
  await pushRights(true,true,true);
  assert.equal(await getAccess(),true);
  await db.query('UPDATE svn_folder_policy SET repository_uuid=$1 WHERE folder_id=$2',[randomUUID(),folder]);
  await post('push/:id/preview',{connectionId:actor.connection,message:'wrong repo'},409);
  await db.query('UPDATE svn_folder_policy SET repository_uuid=$1 WHERE folder_id=$2',[repoId,folder]);
  const checkStatus=async()=>{
    const res=await fetch(url+'/push/'+folder+'/status?connectionId='+actor.connection);
    const status=await res.json();assert.equal(res.status,200,JSON.stringify(status));return status;
  };
  const firstView=await checkStatus();
  assert.equal(firstView.revision,1);
  assert.equal(firstView.canPull,false);
  assert.ok(firstView.receive.every((c:any)=>c.reason));
  assert.equal(firstView.send.length,0);
  assert.equal((await db.query('SELECT 1 FROM svn_commit_review')).rowCount,0);
  const preview = await post('pull/:id/preview');
  await post('pull/:id/apply', { token: preview.token });
  const items = Object.fromEntries(
    (
      await db.query(
        'SELECT artcl_nm,artcl_idntfr FROM doc_artcl WHERE up_artcl_idntfr=$1',
        [folder],
      )
    ).rows.map((r) => [r.artcl_nm, r.artcl_idntfr]),
  );
  await createEntry(settings, owner, folder, '신규.txt', Buffer.from('new'));
  for (const name of ['edit', 'conflict', 'stale'])
    await createEntry(
      settings,
      owner,
      folder,
      name,
      Buffer.from(name + '-new'),
      undefined,
      { id: items[name], revision: 0 },
    );
  await transaction(db, async (c) => {
    await changeEntry(c, owner, items.remove, 'trash', {});
    await changeEntry(c, owner, items.rename, 'rename', { name: 'renamed' });
    await changeEntry(c, owner, items.move, 'move', { parent: items.sub });
  });
  execFileSync('svnmucc', [
    '-m',
    'other',
    'put',
    dir + '/edit',
    pathToFileURL(repo + '/team/conflict').href,
  ]);
  await post(
    'push/:id/preview',
    { connectionId: owner.connection, message: 'unauthorized' },
    403,
  );
  await pushRights(true,false,false);
  const limited=await checkStatus();
  assert.deepEqual(limited.send.filter(c=>!c.reason).map(c=>c.action),['add']);
  await post('push/:id/preview',{connectionId:actor.connection,message:'denied',itemIds:[items.edit]},409);
  await pushRights(true,true,true);
  const status=await checkStatus();
  assert.equal(status.receive.length,0,'local edits must not also appear as incoming conflicts');
  assert.equal(status.send.filter((c:any)=>!c.reason).length,6);
  assert.equal(status.send.filter((c:any)=>c.reason).length,1);
  assert.equal((await db.query('SELECT 1 FROM svn_commit_review')).rowCount,0);
  const restricted=await post('push/:id/preview',{connectionId:actor.connection,message:'selected',itemIds:[items.edit]});
  assert.deepEqual(restricted.changes.map(c=>c.id),[items.edit]);
  await pushRights(true,false,true);
  await post('push/:id/'+restricted.id+'/approve',{groups:[items.edit],confirmed:true},409);
  await pushRights(true,true,true);
  const review = await post('push/:id/preview', {
    connectionId: actor.connection,
    message: 'approved sample',
  });
  assert.equal(
    review.changes.find((c: any) => c.path === 'conflict').reason,
    'SVN 변경 충돌',
  );
  const approve = 'push/:id/' + review.id + '/approve';
  const payload = {
    groups: review.changes.map((c: any) => c.group),
    confirmed: true,
  };
  await post(approve, payload, 400);
  await createEntry(
    settings,
    owner,
    folder,
    'stale',
    Buffer.from('changed-again'),
    undefined,
    { id: items.stale, revision: 1 },
  );
  await post(approve, { ...payload, deleteConfirmed: true }, 202);
  const done = await post('push/:id/' + review.id + '/verify');
  assert.equal(done.applied, 5);
  assert.equal(done.revision, 3);
  assert.equal(cat('신규.txt').toString(), 'new');
  assert.equal(cat('edit').toString(), 'edit-new');
  assert.equal(cat('renamed').toString(), 'rename');
  assert.equal(cat('sub/move').toString(), 'move');
  assert.equal(cat('stale').toString(), 'stale');
  assert.equal(
    execFileSync('svnlook', ['author', repo], { encoding: 'utf8' }).trim(),
    'writer',
  );
  await post(approve, { ...payload, deleteConfirmed: true }, 409);
  assert.equal(
    execFileSync('svnlook', ['youngest', repo], { encoding: 'utf8' }).trim(),
    '3',
  );
  const after = await post('pull/:id/preview');
  assert.equal(after.batch.length, 0);

  // Real SVN conflict: a locally modified file may only be overwritten by
  // the pull owner after confirming the exact file, not by a commit-only user.
  assert.deepEqual(status.fileUpdates,[]);
  const ownerStatus=await (await fetch(url+'/push/'+folder+'/status?connectionId='+owner.connection,
    {headers:{'x-test-owner':'yes'}})).json();
  const target=ownerStatus.fileUpdates.find((item:any)=>item.id===items.conflict);
  assert.ok(target?.conflict);
  const update=await post('pull/:id/preview',{overwriteId:items.conflict});
  assert.equal(update.changes[0].choice,target.choice);
  const applied=await post('pull/:id/apply',{overwriteId:items.conflict,token:update.token,
    selection:[target.choice],overwriteConfirmed:true});
  assert.equal(applied.applied,1);
  const currentHash=async(id:string)=>(await db.query('SELECT file_sha256 FROM doc_artcl WHERE artcl_idntfr=$1',[id])).rows[0].file_sha256;
  assert.equal(await currentHash(items.conflict),sha256(cat('conflict')));
  assert.equal(await currentHash(items.stale),sha256(Buffer.from('changed-again')));
  assert.equal(execFileSync('svnlook',['youngest',repo],{encoding:'utf8'}).trim(),'3');

  const batch = [];
  for (let n = 0; n < 10; n++)
    batch.push(
      await createEntry(
        settings,
        owner,
        folder,
        'batch-' + n,
        Buffer.from('data-' + n),
      ),
    );
  const previewRequest = { connectionId: actor.connection, message: '9 of 10' };
  const groups = batch.map((item) => item.id);
  const approveBatch = { groups, confirmed: true };
  const rejected = await post('push/:id/preview', previewRequest);
  await post('push/:id/' + rejected.id + '/reject', {}, 204);
  await post('push/:id/' + rejected.id + '/approve', approveBatch, 409);
  const expired = await post('push/:id/preview', previewRequest);
  await db.query(
    "UPDATE svn_commit_review SET expires_at=now()-interval '1 second' WHERE id=$1",
    [expired.id],
  );
  await post('push/:id/' + expired.id + '/approve', approveBatch, 409);
  const before = await post('push/:id/preview', previewRequest);
  await createEntry(
    settings,
    owner,
    folder,
    'batch-9',
    Buffer.from('updated elsewhere'),
    undefined,
    { id: groups[9], revision: 0 },
  );
  const final = await post('push/:id/' + before.id + '/approve', approveBatch);
  assert.equal(final.applied, 9);
  assert.equal(final.skipped, 1);
  assert.equal(final.revision, 4);
  assert.ok(!(await list()).some((x) => x.path === 'batch-9'));
  for (let n = 0; n < 9; n++)
    assert.equal(cat('batch-' + n).toString(), 'data-' + n);

  await t.test(
    'Google Drive selective commit into isolated SVN, recovery without replay',
    async () => {
      const drive = randomUUID(),
        binding = randomUUID(),
        scope = {
          account: actor.id,
          session: 'd'.repeat(64),
          drive,
          binding,
          root: 'project',
        };
      await db.query(
        "INSERT INTO lgn_ssn(ssn_tkn_sha256,acnt_idntfr,expry_dt,active_space_idntfr) VALUES($1,$2,now()+interval '5 minutes',1)",
        [scope.session, actor.id],
      );
      await db.query(
        "INSERT INTO personal_drive_connection(id,account_id,provider,sealed_token,root_id,root_name) VALUES($1,$2,'google','fixture','project','project')",
        [drive, actor.id],
      );
      const baseline = (await list())
        .filter((x) => /^batch-[0-3]$/.test(x.path))
        .map((x) => ({ ...x, id: x.path, hash: x.etag }));
      const data = new Map([
        ['batch-0', 'edited'],
        ['batch-1', 'data-1'],
        ['batch-2', 'data-2'],
        ['new', 'added'],
        ['stale-google', 'stale'],
        ['native', 'exported'],
      ]);
      const files = [...data].map(([id, value]) => ({
        id,
        path:
          id === 'batch-1'
            ? 'renamed-google'
            : id === 'batch-2'
              ? 'sub/moved-google'
              : id,
        version: '1',
        size: value.length,
        folder: false,
        ...(id === 'native'
          ? {
              mimeType: 'application/vnd.google-apps.document',
              reason: 'Google 문서 변환 미지원',
            }
          : { hash: sha256(value) }),
      }));
      const staged = files
        .filter((f) => !['batch-1', 'batch-2'].includes(f.id))
        .map((f) => ({
          ...f,
          target: f.id === 'native' ? 'native.docx' : f.path,
          etag: baseline.find((b) => b.id === f.id)?.etag,
        }));
      await db.query(
        "INSERT INTO google_svn_binding(id,drive_id,root_id,folder_id,ancestors,svn_id,directory,baseline,sync_state) VALUES($1,$2,'project','project','{}',$3,'team',$4,$5)",
        [
          binding,
          drive,
          actor.connection,
          JSON.stringify(baseline),
          { staged },
        ],
      );
      let submissions = 0,
        loseReceipt = true;
      const config = { ...env, CIBO_GOOGLE_SVN_COMMIT_TARGET: '' };
      const svc = googleCommits({ db, serverEnv: config,personalSvnSource:()=>({list,read:async item=>cat(item.path)}) }, (cred) => {
        const remote = svnRemote(cred, [], {
          root: 'svn://127.0.0.1:' + port + '/repo/team',
          list,
        });
        return {
          ...remote,
          submit: async (...args) => {
            submissions++;
            await remote.submit(...args);
            throw Error('lost response');
          },
          receipt: async (...args) => {
            if (loseReceipt) return;
            return remote.receipt(...args);
          },
        };
      });
      const ctx = {
        scope,
        browser: {
          inventory: async () => [
            ...files,
            { id: 'sub', path: 'sub', version: '1', folder: true, size: null },
          ],
        },
        store: {
          readForCommit: async (id: string, mime?: string) => {
            if (id === 'native') assert.match(mime!, /wordprocessingml/);
            return Buffer.from(data.get(id)!);
          },
          trashed: async (id: string) => id === 'batch-3',
        },
        recheck: async () => {},
      };
      await assert.rejects(svc.preview(ctx), /활성화/);
      config.CIBO_GOOGLE_SVN_COMMIT_TARGET = sha256(
        JSON.stringify([binding, address, 'team', repoId]),
      );
      const inherited = await svc.permission(scope);
      assert.equal(inherited.enabled,true);
      const blocked = await svc.permission(scope,{enabled:false,version:inherited.version});
      await assert.rejects(svc.preview(ctx), /활성화/);
      await assert.rejects(svc.permission(scope,{enabled:true,version:inherited.version}));
      config.CIBO_GOOGLE_SVN_COMMIT_TARGET='0'.repeat(64);
      const enabled = await svc.permission(scope,{enabled:true,version:blocked.version});
      assert.equal(enabled.enabled,true);
      assert.equal((await svc.permission(scope)).enabled,true);
      const plan = await svc.preview(ctx);
      assert.deepEqual(
        plan.entries.filter((e) => e.reason),
        [],
      );
      assert.equal(plan.entries.length, 7);
      const body = {
        review: plan.review,
        groups: plan.entries.map((e) => e.group),
        confirmDelete: true,
        message: 'Drive to SVN',
      };
      await assert.rejects(
        svc.start({ ...ctx, scope: { ...scope, session: 'other' } }, body),
      );
      await assert.rejects(svc.start(ctx, { ...body, confirmDelete: false }));
      files.find((f) => f.id === 'stale-google')!.version = '2';
      const wait = async (job: { phase: string }) => {
        for (let i = 0; i < 600 && !['완료', '보류'].includes(job.phase); i++)
          await new Promise((resolve) => setTimeout(resolve, 50));
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      const { job } = await svc.start(ctx, body);
      await assert.rejects(svc.start(ctx, body));
      await wait(job);
      assert.equal(job.skipped, 1, JSON.stringify(job));
      assert.equal(job.phase, '보류');
      await assert.rejects(svc.preview(ctx), /먼저/);
      loseReceipt = false;
      const retry = await svc.start(ctx, {}, true);
      await wait(retry.job);
      assert.equal(retry.job.revision, 5, JSON.stringify(retry.job));
      assert.equal(submissions, 1);
      for (const [p, value] of [
        ['batch-0', 'edited'],
        ['renamed-google', 'data-1'],
        ['sub/moved-google', 'data-2'],
        ['new', 'added'],
        ['native.docx', 'exported'],
      ])
        assert.equal(cat(p).toString(), value);
      assert.ok(
        !(await list()).some((x) =>
          ['batch-1', 'batch-2', 'batch-3', 'stale-google'].includes(x.path),
        ),
      );
      assert.equal((await svc.status(scope)).history[0].revision, 5);
      assert.deepEqual(
        (
          await db.query(
            'SELECT sync_state FROM google_svn_binding WHERE id=$1',
            [binding],
          )
        ).rows[0].sync_state.staged.map((x) => x.id),
        ['stale-google'],
      );
      config.CIBO_GOOGLE_SVN_COMMIT_TARGET='0'.repeat(64)+','+config.CIBO_GOOGLE_SVN_COMMIT_TARGET;
      const content='new content without staging';
      data.set('direct',content);
      files.push({id:'direct',path:'sub/direct.txt',version:'1',folder:false,size:content.length,hash:sha256(content)});
      await assert.rejects(svc.preview(ctx,{fileIds:['batch-0']}),/충돌/);
      const second='another unstaged file for review';
      data.set('second',second);
      files.push({id:'second',path:'sub/second.txt',version:'1',folder:false,size:second.length,hash:sha256(second)});
      const pair=await svc.preview(ctx,{fileIds:['direct','second']});
      assert.deepEqual(pair.entries.map(e=>e.path),['sub/direct.txt','sub/second.txt']);
      const single=await svc.preview(ctx,{fileIds:['direct']});
      assert.deepEqual(single.entries.map(e=>e.path),['sub/direct.txt']);
      const direct=await svc.start(ctx,{review:single.review,groups:[single.entries[0].group],confirmDelete:false,message:'direct from list'});
      await wait(direct.job);
      assert.equal(direct.job.revision,6,JSON.stringify(direct.job));
      assert.equal(cat('sub/direct.txt').toString(),content);
      assert.ok(!(await list()).some(x=>x.path==='stale-google'));
      data.set('direct',content+' changed');
      const f=files.find(x=>x.id==='direct')!;
      f.version='2';f.hash=sha256(data.get('direct')!);f.size=data.get('direct')!.length;
      const modification=await svc.preview(ctx,{fileIds:['direct']});
      assert.equal(modification.entries[0].action,'modify');
      f.version='3';
      const stale=await svc.start(ctx,{review:modification.review,groups:[modification.entries[0].group],confirmDelete:false,message:'skip stale'});
      await wait(stale.job);
      assert.equal(stale.job.skipped,1);
      assert.equal(submissions,2);
      let granted=true;
      const proposals=commitRequests('https://example.test',svc,async(token,id)=>granted&&token==='test-token'&&id===binding?{id:binding,drive,root:scope.root,account:actor.id,label:'project',directory:'team'}:undefined,async(s,recheck)=>({...ctx,scope:s,recheck}));
      const prepared=await proposals.prepare('test-token',actor.id,{bindingId:binding,fileIds:['second'],message:'Web approval'});
      const id=prepared.requestId;
      const link=await proposals.requestApproval('test-token',actor.id,id);
      assert.equal(link.state,'awaiting_approval');
      assert.equal(submissions,2);
      granted=false;
      await assert.rejects(proposals.decide(actor.id,id,scope.session,'approve'));
      await assert.rejects(proposals.status('test-token',actor.id,id));
      granted=true;
      await assert.rejects(proposals.decide(owner.id,id,scope.session,'approve'));
      const accepted=await proposals.decide(actor.id,id,scope.session,'approve');
      await assert.rejects(proposals.decide(actor.id,id,scope.session,'approve'));
      await wait(accepted.job!);
      const done=await proposals.status('test-token',actor.id,id);
      assert.equal(done.state,'completed',JSON.stringify(done));
      assert.equal(done.job?.revision,7);
      assert.equal(cat('sub/second.txt').toString(),second);
      assert.equal(submissions,3);

    },
  );
  const imported=await createEntry(settings,owner,items.sub,'사내NAS_도입계획서_V0.4.docx',Buffer.from('selected item'));
  await pushRights(true,false,false);
  const picked=await post('push/:id/preview',{connectionId:actor.connection,message:'single upload',itemIds:[imported.id]});
  assert.equal(picked.changes.length,1);
  const sent=await post('push/:id/'+picked.id+'/approve',{groups:[imported.id],confirmed:true});
  assert.equal(sent.applied,1);
  assert.equal(cat('sub/사내NAS_도입계획서_V0.4.docx').toString(),'selected item');
  assert.ok(!(await list()).some(x=>x.path==='batch-9'));
});
