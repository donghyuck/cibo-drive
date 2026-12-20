import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { HttpError } from './drive-db.js';
import type { googleDrive } from './google-drive.js';

type Browser = ReturnType<ReturnType<typeof googleDrive>['browser']>;
type Link = {
  id: string;
  folder_id: string;
  directory: string;
  address: string;
  label: string | null;
  revision: string;
};
type Root = { id: string; name: string };

const stale = () =>
  new HttpError(409, '연결 정보가 변경되었습니다. 설정을 다시 열어 주세요.');

// Plan with live Google IDs, not names or the ancestor trail captured at link time.
// No network request is made while the account or binding rows are locked.
export async function prepareRootTransfer(
  db: Pool,
  drive: string,
  account: string,
  oldRoot: string,
  before: Root[],
  after: Root[],
  browserForDrive: () => Promise<Browser>,
) {
  const bindings = async (tx?: PoolClient) =>
    (
      await (tx ?? db).query<Link>(
        `SELECT b.id,b.folder_id,b.directory,s.address,b.mcp_review_label AS label,
       md5(jsonb_build_array(b.svn_id,b.baseline,b.sync_state,b.mcp_review_label)::text) AS revision
       FROM google_svn_binding b JOIN personal_svn_connection s ON s.id=b.svn_id
       WHERE b.drive_id=$1 AND b.root_id=$2 AND s.account_id=$3 ORDER BY b.id` +
          (tx ? ' FOR UPDATE OF b' : ''),
        [drive, oldRoot, account],
      )
    ).rows;
  const links = await bindings();
  const keep = new Set(after.map((r) => r.id));
  const replacement = after.find((r) => !before.some((old) => old.id === r.id));
  const moves: { id: string; root: string; chain: string[] }[] = [];
  const outside: { name: string; repository: string }[] = [];
  const browser =
    links.length && keep.size ? await browserForDrive() : undefined;
  const myDrive = await browser?.root();
  for (const link of links) {
    const trail =
      browser && myDrive
        ? await browser.folderTrail(myDrive, link.folder_id)
        : [];
    const chain = trail.map((item) => item.id);
    const root =
      replacement && chain.includes(replacement.id)
        ? replacement.id
        : [...chain].reverse().find((id) => keep.has(id));
    if (root) moves.push({ id: link.id, root, chain });
    else
      outside.push({
        name:
          trail.at(-1)?.name ??
          link.label ??
          link.directory.split('/').at(-1) ??
          '',
        repository: [link.address.replace(/\/$/, ''), link.directory]
          .filter(Boolean)
          .join('/'),
      });
  }
  const token = createHash('sha256')
    .update(
      JSON.stringify([drive, oldRoot, before, after, links, moves, outside]),
    )
    .digest('hex');
  return async (tx: PoolClient, current: Root[], confirmation: unknown) => {
    if (
      JSON.stringify(current) !== JSON.stringify(before) ||
      JSON.stringify(await bindings(tx)) !== JSON.stringify(links)
    )
      throw stale();
    if (outside.length && confirmation !== token)
      return { svnImpact: { token, outside, retained: moves.length } };
    for (const link of links) {
      const lock = await tx.query(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1,5987)) AS acquired',
        [link.id],
      );
      if (!lock.rows[0].acquired)
        throw new HttpError(409, '동기화가 끝난 뒤 폴더 연결을 변경하세요.');
      const move = moves.find((m) => m.id === link.id);
      const saved = move
        ? await tx.query(
            'UPDATE google_svn_binding SET root_id=$4,ancestors=$5 WHERE id=$1 AND drive_id=$2 AND root_id=$3',
            [link.id, drive, oldRoot, move.root, move.chain],
          )
        : await tx.query(
            'DELETE FROM google_svn_binding WHERE id=$1 AND drive_id=$2 AND root_id=$3',
            [link.id, drive, oldRoot],
          );
      if (saved.rowCount !== 1) throw stale();
    }
    return { svnRetained: moves.length, svnRemoved: outside.length };
  };
}
