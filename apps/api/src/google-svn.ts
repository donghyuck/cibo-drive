import type { SyncEvent } from './google-selection.js';
import { randomUUID } from 'node:crypto';
import { ignoreMatcher, parseIgnore } from './google-ignore.js';
import {
  mappedFiles,
  plan,
  applySelection,
  type SyncState,
} from './google-selection.js';
import type { SyncStore } from './google-sync-store.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Settings } from './drive.js';
import { HttpError, transaction } from './drive-db.js';
import { personalSvnCredentials } from './personal-svn.js';
import { directoryUrl, listSvnDirectories } from './svn-directories.js';
import { svnPullSource, type SvnScan } from './svn-pull-source.js';
import {
  compareGoogleSvn,
  type Baseline,
  type SvnHashes,
} from './google-svn-compare.js';
import type { googleDrive, DriveScan } from './google-drive.js';

type Browser = ReturnType<ReturnType<typeof googleDrive>['browser']>;
type Scope = { drive: string; account: string; root: string };
const unavailable = () =>
  new HttpError(404, 'Google Drive와 SVN 연결을 찾을 수 없습니다.');
const targets = z
  .object({ connectionId: z.uuid(), path: z.string().max(2048) })
  .strict();

export function googleSvn(settings: Settings) {
  const { db } = settings;
  // Process-local and separate from the common ancestor used to infer direction.
  // Never serve cached results instead of rechecking both inventories.
  const versions = new Map<
    string,
    { owner: string; expires: number; hashes: SvnHashes }
  >();
  // Shorter lifetime than hashes, since these also hold private paths.
  const checkpoints = new Map<
    string,
    {
      owner: string;
      expires: number;
      google: DriveScan['next'];
      svn: SvnScan['next'];
    }
  >();
  const ongoing = new Map<string, ReturnType<typeof runComparison>>();
  async function lookup({ drive, account, root }: Scope, trail: string[]) {
    const {
      rows: [row],
    } = await db.query(
      `SELECT b.id,b.folder_id AS "folderId",s.address,COALESCE(b.sync_state->'ignore','[]'::jsonb) AS "ignore",b.sync_state->>'generation' AS "generation",b.mcp_review_label IS NOT NULL AS "reviewEnabled",b.directory AS path,b.checked_at AS "checkedAt"
    FROM google_svn_binding b JOIN personal_svn_connection s ON s.id=b.svn_id
    JOIN personal_drive_connection d ON d.id=b.drive_id AND d.account_id=s.account_id
    WHERE b.drive_id=$1 AND s.account_id=$2 AND b.root_id=$3 AND b.folder_id=ANY($4::text[])
    ORDER BY array_position($4::text[],b.folder_id) DESC LIMIT 1`,
      [drive, account, root, trail],
    );
    return row ?? null;
  }
  async function link(
    scope: Scope,
    browser: Browser,
    folder: string,
    body: unknown,
  ) {
    const parsed = targets.safeParse(body);
    if (!parsed.success)
      throw new HttpError(400, 'SVN 리포지토리와 경로를 확인하세요.');
    const { drive, account, root } = scope,
      { connectionId, path } = parsed.data;
    const { row, password } = await personalSvnCredentials(
      settings,
      connectionId,
      account,
    );
    directoryUrl(row.address, path);
    await (settings.personalSvnDirectories ?? listSvnDirectories)(
      row.address,
      path,
      row.username,
      password,
      true,
    );
    // A connected subfolder may itself be registered as a separate drive root.
    // Check the entire provider path without expanding the authorized scope.
    const chain = await browser.ancestry(await browser.root(), folder);
    if (!chain.includes(root)) throw unavailable();
    await transaction(db, async (tx) => {
      const valid = await tx.query(
        `SELECT 1 FROM personal_drive_connection d JOIN personal_svn_connection s ON d.account_id=s.account_id
      JOIN user_acnt a ON a.acnt_idntfr=d.account_id WHERE d.id=$1 AND d.account_id=$2 AND d.provider='google'
      AND (d.root_id=$3 OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',$3::text)))
      AND s.id=$4 AND a.acnt_stts_cd='active' FOR UPDATE OF d FOR SHARE OF s,a`,
        [drive, account, root, connectionId],
      );
      if (!valid.rowCount) throw unavailable();
      const existing = await tx.query(
        'SELECT 1 FROM google_svn_binding WHERE drive_id=$1 AND (folder_id=ANY($2::text[]) OR $3=ANY(ancestors))',
        [drive, chain, folder],
      );
      if (existing.rowCount)
        throw new HttpError(
          409,
          '이 폴더 또는 상·하위 폴더에 이미 SVN이 연결되어 있습니다.',
        );
      await tx.query(
        'INSERT INTO google_svn_binding(drive_id,root_id,folder_id,ancestors,svn_id,directory) VALUES ($1,$2,$3,$4,$5,$6)',
        [drive, root, folder, chain, connectionId, path],
      );
    });
    return lookup(scope, chain);
  }
  async function disconnect({ drive, account, root }: Scope, id: string) {
    if (!z.uuid().safeParse(id).success) throw unavailable();
    const removed = await db.query(
      `DELETE FROM google_svn_binding b USING personal_drive_connection d
   WHERE b.id=$1 AND b.drive_id=$2 AND b.root_id=$3 AND b.drive_id=d.id AND d.account_id=$4
   AND pg_try_advisory_xact_lock(hashtextextended(b.id::text,5987))
   AND (b.commit_log->0 IS NULL OR b.commit_log->0->>'revision' IS NOT NULL)`,
      [id, drive, root, account],
    );
    if (!removed.rowCount)
      throw new HttpError(
        409,
        '연결과 진행 중인 동기화·커밋 결과를 확인하세요.',
      );
    versions.delete(id);
    checkpoints.delete(id);
  }
  async function compare(
    scope: Scope,
    browser: Browser,
    id: string,
    reviewOnly = false,
  ) {
    const key = JSON.stringify([
      scope.account,
      scope.drive,
      scope.root,
      id,
      reviewOnly,
    ]);
    const active = ongoing.get(key);
    if (active) return active;
    if (ongoing.size >= 3)
      throw new HttpError(429, '비교 중입니다. 잠시 후 다시 시도하세요.');
    const pending = runComparison(scope, browser, id, reviewOnly)
      .catch((error) => {
        checkpoints.delete(id);
        throw error;
      })
      .finally(() => ongoing.delete(key));
    ongoing.set(key, pending);
    return pending;
  }
  async function runComparison(
    { drive, account, root }: Scope,
    browser: Browser,
    id: string,
    reviewOnly = false,
    forApply = false,
  ) {
    if (!z.uuid().safeParse(id).success) throw unavailable();
    const {
      rows: [link],
    } = await db.query<{
      folder_id: string;
      directory: string;
      svn_id: string;
      baseline: Baseline[];
      sync_state: SyncState;
    }>(
      `
    SELECT b.folder_id,b.directory,b.svn_id,b.baseline,b.sync_state FROM google_svn_binding b
    JOIN personal_drive_connection d ON d.id=b.drive_id
    WHERE b.id=$1 AND b.drive_id=$2 AND b.root_id=$3 AND d.account_id=$4
    AND (NOT $5::boolean OR b.mcp_review_label IS NOT NULL)`,
      [id, drive, root, account, reviewOnly],
    );
    if (!link) throw unavailable();
    const { row, password } = await personalSvnCredentials(
      settings,
      link.svn_id,
      account,
    );
    const owner = createHash('sha256')
      .update(
        JSON.stringify([
          account,
          drive,
          root,
          link.folder_id,
          link.svn_id,
          link.sync_state.ignore,
          link.sync_state.generation,
          link.directory,
          row.address,
          row.username,
          row.sealed_password,
        ]),
      )
      .digest('hex');
    const now = Date.now();
    for (const [key, entry] of versions)
      if (entry.expires <= now) versions.delete(key);
    const cached = versions.get(id);
    const previous = cached?.owner === owner ? cached : undefined;
    const source = (settings.personalSvnSource ?? svnPullSource)(
      row.address,
      link.directory,
      row.username,
      password,
    );
    for (const [key, entry] of checkpoints)
      if (entry.expires <= now) checkpoints.delete(key);
    const savedScan = checkpoints.get(id);
    const prior =
      !forApply && savedScan?.owner === owner ? savedScan : undefined;
    const ignore = ignoreMatcher(link.sync_state.ignore ?? []);
    const suppressed = new Set(
      [...(link.sync_state.aliases ?? []), ...(link.sync_state.exports ?? [])]
        .filter((a) => ignore(a.physical, false) || ignore(a.path, false))
        .flatMap((a) => [a.physical, a.path]),
    );
    const excluded = (path: string, folder: boolean) =>
      ignore(path, folder) || suppressed.has(path.normalize('NFC'));
    const hidden = link.baseline.filter((x) => excluded(x.path, x.folder));
    const first: DriveScan = { previous: prior?.google, ignore: excluded };
    const [files, remote] = await Promise.all([
      browser.inventory(root, link.folder_id, first),
      source.list(false, true, true, {
        previous: prior?.svn,
        ignore: excluded,
      }),
    ]);
    const { rows, baseline, hashes } = await compareGoogleSvn(
      mappedFiles(files, link.sync_state).filter(
        (x) => !excluded(x.path, x.folder),
      ),
      remote.filter((x) => !excluded(x.path, x.folder)),
      link.baseline.filter((x) => !excluded(x.path, x.folder)),
      (item) => source.read(item),
      previous?.hashes,
    );
    // SVN authorization changes need not create a revision. Always check
    // the visible tree once without trusting cached subdirectories.
    const last: DriveScan = {
      previous: forApply ? undefined : first.next,
      ignore: excluded,
    };
    const verify: SvnScan = { ignore: excluded };
    const [current, latest] = await Promise.all([
      browser.inventory(root, link.folder_id, last),
      source.list(false, true, true, verify),
    ]);
    if (
      JSON.stringify(files) !== JSON.stringify(current) ||
      JSON.stringify(remote) !== JSON.stringify(latest)
    )
      throw new HttpError(
        409,
        '비교 중 파일이 변경되었습니다. 다시 비교하세요.',
      );
    function publish() {
      checkpoints.delete(id);
      if (checkpoints.size >= 8)
        checkpoints.delete(checkpoints.keys().next().value!);
      checkpoints.set(id, {
        owner,
        expires: prior?.expires ?? now + 120000,
        google: last.next,
        svn: verify.next,
      });
      versions.delete(id);
      if (versions.size >= 32) versions.delete(versions.keys().next().value!);
      versions.set(id, {
        owner,
        expires: previous?.expires ?? now + 15 * 60_000,
        hashes,
      });
    }
    if (reviewOnly) {
      const valid = await db.query(
        `SELECT 1 FROM google_svn_binding WHERE id=$1 AND drive_id=$2
           AND mcp_review_label IS NOT NULL AND baseline=$3::jsonb AND sync_state=$4::jsonb AND root_id=$5`,
        [
          id,
          drive,
          JSON.stringify(link.baseline),
          JSON.stringify(link.sync_state),
          root,
        ],
      );
      if (!valid.rowCount) throw unavailable();
      publish();
      return {
        rows,
        checkedAt: new Date().toISOString(),
        hasExclusions: !!link.sync_state.ignore?.length,
      };
    }
    const data = { files, remote, rows, binding: id, state: link.sync_state };
    if (forApply)
      return {
        rows,
        checkedAt: new Date().toISOString(),
        execution: { data, source, link },
      };
    const saved = await db.query(
      `UPDATE google_svn_binding b SET checked_at=now(),baseline=$5
      FROM personal_drive_connection d JOIN user_acnt a ON a.acnt_idntfr=d.account_id
      JOIN personal_svn_connection s ON s.account_id=d.account_id
      WHERE b.drive_id=d.id AND d.id=$1 AND d.account_id=$2 AND b.root_id=$3 AND b.id=$4
      AND a.acnt_stts_cd='active' AND b.svn_id=s.id AND b.baseline=$6::jsonb AND b.sync_state=$7::jsonb
      RETURNING b.checked_at`,
      [
        drive,
        account,
        root,
        id,
        JSON.stringify([...baseline, ...hidden]),
        JSON.stringify(link.baseline),
        JSON.stringify(link.sync_state),
      ],
    );
    if (!saved.rowCount)
      throw new HttpError(
        409,
        '연결 또는 비교 기준이 바뀌었습니다. 새로고침하세요.',
      );
    publish();
    return { ...plan(data), checkedAt: saved.rows[0].checked_at };
  }
  async function apply(
    scope: Scope,
    browser: Browser,
    id: string,
    store: SyncStore,
    writable: boolean,
    body: unknown,
    report?: (event: SyncEvent) => void,
  ) {
    if (!z.uuid().safeParse(id).success) throw unavailable();
    const client = await db.connect();
    let locked = false;
    try {
      locked = (
        await client.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1,5987)) AS acquired',
          [id],
        )
      ).rows[0].acquired;
      if (!locked)
        throw new HttpError(409, '이 폴더의 동기화가 진행 중입니다.');
      if (
        (
          await client.query(
            "SELECT 1 FROM google_svn_binding WHERE id=$1 AND commit_log->0 IS NOT NULL AND commit_log->0->>'revision' IS NULL",
            [id],
          )
        ).rowCount
      )
        throw new HttpError(409, '이전 커밋 결과를 먼저 확인하세요.');
      const fresh = await runComparison(scope, browser, id, false, true);
      if (!fresh.execution) throw unavailable();
      const { data, source, link } = fresh.execution;
      let previous = JSON.stringify(data.state);
      const params = [id, scope.drive, scope.root, scope.account];
      const allowed = `b.id=$1 AND b.drive_id=$2 AND b.root_id=$3 AND d.account_id=$4
        AND d.id=b.drive_id AND b.sync_state=$5::jsonb AND a.acnt_stts_cd='active'
        AND (d.root_id=b.root_id OR d.additional_roots @> jsonb_build_array(jsonb_build_object('id',b.root_id)))`;
      const tables =
        'personal_drive_connection d JOIN user_acnt a ON a.acnt_idntfr=d.account_id';
      const check = async (parent: string, expected: string) => {
        if (
          !(
            await client.query(
              'SELECT 1 FROM google_svn_binding b,' +
                tables +
                ' WHERE ' +
                allowed,
              [...params, previous],
            )
          ).rowCount
        )
          throw unavailable();
        await browser.ancestry(scope.root, link.folder_id);
        if (parent !== link.folder_id)
          await browser.validateDirectory(link.folder_id, parent, expected);
      };
      const persist = async (state: SyncState, reset: string[] = []) => {
        const next = JSON.stringify(state);
        const saved = await client.query(
          `UPDATE google_svn_binding b SET sync_state=$6::jsonb,
          baseline=COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements(b.baseline) x
            WHERE NOT ((x->>'path')=ANY($7::text[]))),'[]'::jsonb)
          FROM ${tables} WHERE ${allowed}`,
          [...params, previous, next, reset],
        );
        if (!saved.rowCount) throw unavailable();
        previous = next;
      };
      return await applySelection(
        {
          data,
          store,
          folder: link.folder_id,
          writable,
          report,
          read: (item) => source.read(item),
          check,
          persist,
        },
        body,
      );
    } finally {
      checkpoints.delete(id);
      if (locked) {
        try {
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1,5987))',
            [id],
          );
        } catch (error) {
          client.release(true);
          throw error;
        }
      }
      client.release();
    }
  }
  async function updateIgnore(scope: Scope, id: string, body: unknown) {
    const parsed = z
      .object({ rules: z.unknown(), generation: z.uuid().nullable() })
      .strict()
      .safeParse(body);
    if (!parsed.success || !z.uuid().safeParse(id).success)
      throw new HttpError(400, '제외 규칙을 확인하세요.');
    const rules = parseIgnore(parsed.data.rules);
    const ignored = ignoreMatcher(rules);
    await transaction(db, async (tx) => {
      if (
        !(
          await tx.query(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987)) AS acquired',
            [id],
          )
        ).rows[0].acquired
      )
        throw new HttpError(409, '동기화 작업이 끝난 후 다시 시도하세요.');
      const {
        rows: [row],
      } = await tx.query<{ sync_state: SyncState }>(
        `SELECT b.sync_state FROM google_svn_binding b
        JOIN personal_drive_connection d ON d.id=b.drive_id
        WHERE b.id=$1 AND b.drive_id=$2 AND b.root_id=$3 AND d.account_id=$4 FOR UPDATE OF b`,
        [id, scope.drive, scope.root, scope.account],
      );
      if (!row) throw unavailable();
      const state = row.sync_state;
      if ((state.generation ?? null) !== parsed.data.generation)
        throw new HttpError(409, '설정이 변경되었습니다. 새로고침하세요.');
      state.generation = randomUUID();
      state.ignore = rules;
      const muted = new Set(
        [...(state.aliases ?? []), ...(state.exports ?? [])]
          .filter((a) => ignored(a.physical, false))
          .map((a) => a.id),
      );
      state.staged = state.staged?.filter(
        (c) =>
          !muted.has(c.id) &&
          ![c.path, c.from, c.target].some(
            (path) => path && ignored(path, c.folder),
          ),
      );
      await tx.query(
        'UPDATE google_svn_binding SET sync_state=$2 WHERE id=$1',
        [id, JSON.stringify(state)],
      );
    });
    checkpoints.delete(id);
    versions.delete(id);
    return { rules };
  }
  return { link, lookup, disconnect, compare, apply, updateIgnore };
}
