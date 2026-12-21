import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';
import { HttpError } from './drive-db.js';

export type RootOperation = 'read' | 'create' | 'update' | 'delete' | 'purge';
type Actor = {id: string; space_id: number; root_acl_enabled?: boolean};
const active = new AsyncLocalStorage<Actor>();

export function withRootAccess<T>(actor: Actor, work: () => T): T {
  return actor.root_acl_enabled ? active.run(actor, work) : work();
}

export function isRootScopedRequest() {return Boolean(active.getStore());}

export async function scopeRootTransaction(client: pg.PoolClient) {
  const actor = active.getStore();
  if (!actor) return;
  await client.query('SET LOCAL ROLE cibo_drive_scoped');
  await client.query("SELECT set_config('cibo.drive_actor',$1,true),set_config('cibo.drive_space',$2,true)",
    [actor.id,String(actor.space_id)]);
}

// Each standalone query gets its own transaction so the role and actor cannot leak
// to a subsequent borrower of the same PostgreSQL connection.
export function rootScopedPool(db: pg.Pool): pg.Pool {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'query') return async (...args: Parameters<pg.Pool['query']>) => {
        const query = target.query.bind(target) as (...input: unknown[]) => Promise<pg.QueryResult>;
        if (!active.getStore()) return query(...args);
        const client = await target.connect();
        let failedRollback=false;
        try {
          await client.query('BEGIN');
          await scopeRootTransaction(client);
          const result = await (client.query.bind(client) as (...input: unknown[]) => Promise<pg.QueryResult>)(...args);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          try {await client.query('ROLLBACK');} catch {failedRollback=true;}
          throw error;
        } finally { client.release(failedRollback); }
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function requireRootPermission(db: pg.Pool | pg.PoolClient, actor: Actor, storage: number, operation: RootOperation) {
  const result = await db.query('SELECT drive_root_allowed($1,$2,$3,$4) AS allowed',
    [actor.id,actor.space_id,storage,operation]);
  if (!result.rows[0]?.allowed) throw new HttpError(403,'이 팀 드라이브에서 해당 작업 권한이 없습니다.');
}

export async function requireEntryRootPermission(db: pg.Pool | pg.PoolClient, actor: Actor, entry: string, operation: RootOperation) {
  const {rows:[target]} = await db.query('SELECT storage_id FROM doc_artcl WHERE artcl_idntfr=$1 AND doc_space_idntfr=$2',
    [entry,actor.space_id]);
  if (!target) throw new HttpError(404,'항목을 찾을 수 없습니다.');
  await requireRootPermission(db,actor,target.storage_id,operation);
}

export async function requireScopedEntryPermission(db: pg.Pool | pg.PoolClient, entry: string, operation: RootOperation) {
  const actor=active.getStore();
  if (actor) await requireEntryRootPermission(db,actor,entry,operation);
}
