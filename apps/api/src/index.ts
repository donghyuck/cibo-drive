import {reviewerLibrary} from './storage-admin.js';
import { mailContext } from './personal-mail.js';
import { openSecret } from '../../../scripts/recovery/storage.mjs';
import { atlasStore, reviewer, reviewSender } from './reviewer.js';
import {configuredEmbeddings} from './model-settings.js';

import { oauthDiscovery } from './mcp-oauth.js';
import { startWhenActive } from './background-start.js';
import { startIndexing } from './embeddings.js';
import { fillMissingFileSizes } from './file-sizes.js';
import pg from 'pg';
import { runExtraction } from './document-text.js';
import { objectStorage } from './object-storage.js';
import { migrate } from './database.js';
import { driveRouter, googleVerifier, type Settings } from './drive.js';
import { createApp } from './app.js';

const enableLocalMcp = process.env.CIBO_ENABLE_LOCAL_MCP === 'true';
const port = Number(process.env.CIBO_API_PORT ?? 4000);

if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('Invalid CIBO_API_PORT');
if (enableLocalMcp && process.env.NODE_ENV === 'production')
  throw new Error('MCP preview is local development only');

const app = createApp({ enableLocalMcp });
if (process.env.DATABASE_URL) {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await migrate(db);
  if (process.env.CIBO_PGVECTOR === 'true') {
    await db.query('SELECT ARRAY[1]::real[]::public.vector OPERATOR(public.<=>) ARRAY[1]::real[]::public.vector');
  }
  const env = process.env;
  const storage = objectStorage(env, db);
  const origin = env.CIBO_WEB_ORIGIN ?? 'http://127.0.0.1:3000';
  app.use('/.well-known', oauthDiscovery(origin));
  const settings:Settings={
    db,...storage,origin,clientId:env.GOOGLE_CLIENT_ID??'',backupDirectory:env.CIBO_BACKUP_SETTINGS_DIR,
    masterSubject:env.CIBO_MASTER_GOOGLE_SUB??'',verify:googleVerifier(env.GOOGLE_CLIENT_ID??''),
  };
  try{settings.embeddings=await configuredEmbeddings(db,env)}
  catch{console.error('Embedding configuration is invalid. Indexing paused.')}
  void startWhenActive(() => {
    startIndexing(db, () => settings.embeddings);
    void fillMissingFileSizes(db, storage).catch(() =>
      console.warn('File size backfill unavailable'),
    );
    if (env.CIBO_INLINE_EXTRACTION !== 'false')
      void runExtraction(db, storage, { ref: false });
  });
  // Only this outbound adapter can access the designated sender. Never pass db to Atlas.
  const sender=reviewSender(async()=>{
    if(origin!=='https://cibo-drive.duckdns.org'||!settings.masterSubject)throw Error();
    const user='dhson@podosw.com';
    const {rows}=await db.query(
      `SELECT m.id,m.account_id,m.address,m.provider,m.sealed_password
       FROM personal_mail_connection m JOIN user_acnt a ON a.acnt_idntfr=m.account_id
       WHERE a.oidc_subject=$1 AND m.address=$2 AND m.provider='bizbee'
         AND m.send_enabled AND m.mcp_enabled LIMIT 2`,[settings.masterSubject,user]);
    if(rows.length!==1)throw Error();
    const pass=openSecret(env,mailContext(rows[0]),rows[0].sealed_password);
    if(typeof pass!=='string'||!pass)throw Error();
    return {user,pass};
  });
  // Resolve the existing NAVER connection only for the fixed Atlas adapter.
  const samples=atlasStore(async()=>{
    const result=await db.query("SELECT storage_id FROM object_storage WHERE provider='naver' AND region='kr-standard' AND storage_id=2 AND connection_state='active' AND NOT writes_paused");
    if(result.rowCount!==1)throw Error('Atlas storage unavailable');
    return storage.resolveStorage(result.rows[0].storage_id);
  });
  app.use('/api',reviewer(origin,sender,undefined,samples,reviewerLibrary(settings)));
  app.use('/api',driveRouter(settings));
} else {
  app.use('/api', (_req, res) =>
    res.status(503).json({ error: '데이터베이스 설정이 필요합니다.' }),
  );
}
const host = enableLocalMcp
  ? '127.0.0.1'
  : (process.env.CIBO_API_HOST ?? '127.0.0.1');
const server = app.listen(port, host, () => {
  console.log(`Cibo API: http://${host}:${port}/healthz`);
  if (enableLocalMcp)
    console.log(`MCP preview (no file access): http://127.0.0.1:${port}/mcp`);
});

// Stop accepting new connections but finish pending uploads and responses.
process.once('SIGTERM', () => {
  server.close(() => process.exit(0));
});
