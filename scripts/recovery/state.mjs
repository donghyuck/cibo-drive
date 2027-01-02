import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export async function digest(stream) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const bytes of stream) {
    hash.update(bytes);
    size += bytes.length;
  }
  return { size, sha256: hash.digest('hex') };
}
export const digestFile = (path) => digest(createReadStream(path));
export async function command(program, args, env = process.env) {
  const child = spawn(program, args, {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const chunks = [];
  child.stdout.on('data', (b) => chunks.push(b));
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(program + ' failed (' + code + ')');
  return Buffer.concat(chunks).toString().trim();
}
export function pgEnv(connectionString) {
  const u = new URL(connectionString);
  // libpq receives credentials in the child environment, never in argv.
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGSSLMODE: u.searchParams.get('sslmode') || 'prefer',
    ...(u.searchParams.get('sslrootcert')
      ? { PGSSLROOTCERT: u.searchParams.get('sslrootcert') }
      : {}),
  };
}
export const tables = {
  reviewer_drive: 'id',
  drive_label:'id',team_item_label:'item_id,label_id',
  svn_commit_review:'id',document_note:'id',
  ai_job:'id',ai_event:'id',ai_job_file:'job_id,file_id',
  ai_folder_policy: 'folder_id',
  ai_policy_history: 'id',
  object_storage: 'storage_id',
  model_setting:'kind',
  embedding_secret: 'singleton',
  catalog_isbn_setting: 'singleton',
  svn_access_policy: 'singleton',
  doc_sctn_prefix: 'artcl_idntfr,sctn_sn',
  doc_cmp_sctn: 'artcl_idntfr,sctn_sn',
  user_acnt: 'acnt_idntfr',
  doc_space: 'doc_space_idntfr',
  doc_space_acs_authrt: 'acnt_idntfr,doc_space_idntfr',
  team_drive_permission: 'account_id,space_id,storage_id',
  member_auto_approval: 'singleton',
  doc_type_def: 'doc_type_cd',
  doc_artcl: 'artcl_idntfr',
  doc_artcl_ver: 'artcl_idntfr,cn_ver_no',
  doc_artcl_txt: 'artcl_idntfr',
  doc_sctn_idx: 'artcl_idntfr,sctn_sn',
  chg_hstry: 'chg_hstry_sn',
  embed_daily_usage: 'doc_space_idntfr,usage_day,provider_nm,mdl_nm,dimension_cnt,usage_type_cd',
  embed_use_stats: 'doc_space_idntfr,provider_nm,mdl_nm,dimension_cnt,usage_type_cd',
};
// Hash canonical per-row digests in primary-key order. Payloads, including
// extracted text and thumbnail bytes, stay in PostgreSQL during comparison.
export const optionalTables = new Set([
  'reviewer_drive',
  'drive_label','team_item_label','team_drive_permission','member_auto_approval',
  'svn_commit_review','document_note',
  'ai_folder_policy', 'ai_policy_history', 'ai_job','ai_event','ai_job_file',
  'model_setting', 'embedding_secret', 'catalog_isbn_setting', 'svn_access_policy', 'object_storage', 'doc_cmp_sctn', 'doc_sctn_prefix', 'doc_type_def',
  'doc_artcl_ver', 'doc_sctn_idx', 'embed_use_stats', 'embed_daily_usage',
]);

export async function metadata(db) {
  await db.query("SET TIME ZONE 'UTC'");
  const result = {};
  for (const [name, pk] of Object.entries(tables)) {
    // These tables were introduced after the first supported archives.
    if (
      optionalTables.has(name) &&
      !(await db.query('SELECT to_regclass($1) AS id', ['public.' + name]))
        .rows[0].id
    )
      continue;
    const {
      rows: [row],
    } = await db.query(`SELECT count(*)::int AS count,
      encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'),'' ORDER BY ${pk}),''),'UTF8')),'hex') AS sha256 FROM public.${name} t`);
    result[name] = row;
  }
  return result;
}

export async function versionObjects(db, scoped) {
  return (
    await db.query(`
    SELECT artcl_idntfr AS id, cn_ver_no AS revision, s3_objt_key AS key,
           ${scoped ? 'storage_id AS "storageId",' : ''}
           file_sz::float8 AS size, file_sha256 AS sha256
    FROM public.doc_artcl_ver ORDER BY artcl_idntfr,cn_ver_no`)
  ).rows;
}
