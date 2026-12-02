import pg from 'pg';
import { runExtraction } from './document-text.js';
import { objectStorage } from './object-storage.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required for extraction');
const { s3, bucket } = objectStorage(process.env);
const db = new pg.Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 5000,
  application_name: 'cibo-extraction-worker',
});
db.on('error', () => console.error('Extraction database connection lost'));

const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
console.info('Cibo extraction worker started');
try {
  await runExtraction(db, s3, bucket, { signal: shutdown.signal });
} finally {
  await db.end();
  s3.destroy();
}
