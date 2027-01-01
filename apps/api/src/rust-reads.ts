import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';

// Run inside the existing API cgroup. No externally listening port or storage keys.
// Route handlers are mounted after the same login and role guards as their Node peers.
export function rustReads(origin: string, clientId: string): RequestHandler {
  const disabled: RequestHandler = (_req, _res, next) => next();
  if (process.env.CIBO_NATIVE_READS !== 'on') return disabled;
  const fixture = process.env.CIBO_FIXTURE === 'isolated' && origin === 'http://127.0.0.1:3000';
  if (!fixture && (!origin.startsWith('https://') || process.env.CIBO_FIXTURE)) return disabled;
  const secret = randomBytes(32).toString('hex');
  const env: NodeJS.ProcessEnv = { CIBO_READ_SECRET:secret, GOOGLE_CLIENT_ID:clientId };
  if (!fixture) env.CIBO_DRIVE_ORIGIN = origin;
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(DATABASE_URL|CIBO_STORAGE_BINDING_MODE|CIBO_BACKUP_SETTINGS_DIR|(?:CIBO_STORAGE_\d+_)?S3_(?:ENDPOINT|REGION|BUCKET))$/.test(key) ||
        (fixture && ['CIBO_SCHEMA','CIBO_FIXTURE'].includes(key))) env[key] = value;
  }
  const child = spawn(fixture ? '/app/apps/rust-api/target/release/cibo-rust-api' : '/app/cibo-rust-api',
    ['--serve-reads'], {env,stdio:['ignore','pipe','ignore']});
  let ready = false;
  child.stdout.on('data', buf => {
    if (buf.toString().includes('READY http://127.0.0.1:4017/api/')) {
      ready = true;
      console.info('Rust read worker ready');
    }
  });
  const stopped = () => { ready = false; console.error('Rust read worker unavailable'); };
  child.once('error', stopped);
  child.once('exit', stopped);
  process.once('exit', () => { if (child.exitCode === null) child.kill(); });
  const paths = new Set(['/config','/admin/storage','/team/storage','/admin/backup','/document-types','/storage-roots','/upload-policy','/keywords']);
  return async (req, res, next) => {
    if (!ready || req.method !== 'GET' || !paths.has(req.path) || req.url !== req.path) return next();
    const headers: Record<string,string> = {'x-cibo-read-secret':secret};
    if (req.path !== '/config') {
      const session = req.headers.cookie?.split(';').map(x=>x.trim()).filter(x=>x.startsWith('cibo_session='));
      if (!res.locals.user || session?.length !== 1 || !/^cibo_session=[\w-]+$/.test(session[0])) return next();
      headers.cookie = session[0];
      headers['x-cibo-team'] = String(res.locals.user.space_id ?? 0);
    }
    try {
      const r = await fetch('http://127.0.0.1:4017/api'+req.path, {
        headers, redirect:'error', signal:AbortSignal.timeout(2000)
      });
      if (r.status === 200 && r.headers.get('content-type') === 'application/json') {
        const body = await r.json();
        res.set('X-Cibo-Runtime','rust').json(body);
        return;
      }
      await r.body?.cancel();
    } catch {
      // Retry only these idempotent reads in the existing authenticated router.
    }
    next();
  };
}
