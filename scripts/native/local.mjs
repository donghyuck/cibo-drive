import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import pg from 'pg';
import {launchRust, migrateFixture} from './fixture.mjs';

export async function withLocalRust(run, reviewer) {
  const env = parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));
  const url = new URL(env.DATABASE_URL);
  if (url.host !== '127.0.0.1:54329' || url.protocol !== 'postgresql:' ||
      url.pathname !== '/cibo' || url.search || env.S3_ENDPOINT !== 'http://127.0.0.1:8333')
    throw Error('Only the local Compose fixture is supported');
  const schema = 'bench_' + randomUUID().replaceAll('-','');
  const db = new pg.Pool({connectionString:url.href, max:1, connectionTimeoutMillis:5000});
  const stores = new Map([[1, {endpoint:env.S3_ENDPOINT, region:env.S3_REGION, bucket:env.S3_BUCKET,
    access:env.S3_ACCESS_KEY_ID, secret:env.S3_SECRET_ACCESS_KEY}]]);
  let created = false, api;
  try {
    await db.query('CREATE SCHEMA ' + schema);
    created = true;
    await migrateFixture(url.href, schema);
    await migrateFixture(url.href, schema);
    api = await launchRust({url:url.href, schema, stores, reviewer});
    return await run(api);
  } finally {
    try { await api?.stop(); }
    finally {
      try { if (created) await db.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await db.end(); }
    }
  }
}
