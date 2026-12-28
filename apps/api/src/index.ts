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
