import express from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { HttpError, transaction, lockSpace } from './drive-db.js';
import { storageOwnedBy } from './object-storage.js';

type Actor = {
  id: string;
  space_id: number;
  role: 'admin' | 'editor' | 'viewer';
};
type PersonalTrail = (
  account: string,
  drive: string,
  root: string,
  item: string,
  provider: 'google' | 'onedrive' | 'mybox',
  children?: string[],
) => Promise<string[]>;
const text = (max: number) =>
  z
    .string()
    .trim()
    .transform((v) => v.normalize('NFC'))
    .pipe(
      z
        .string()
        .max(max)
        .regex(/^[^\0-\x1f\x7f]*$/),
    );
const name = text(48).pipe(z.string().min(1));
const fields = z
  .object({
    name,
    color: z.enum(['teal', 'blue', 'violet', 'amber', 'rose', 'green']),
    aliases: z.array(name).max(16),
    description: text(240),
    inherit: z.boolean(),
  })
  .strict();
const target = z.union([
  z.object({ provider: z.literal('team'), item: z.uuid() }).strict(),
  z
    .object({
      provider: z.enum(['google', 'onedrive','mybox']),
      item: z.string().min(1).max(512),
      drive: z.uuid(),
      root: z.string().min(1).max(512),
    })
    .strict(),
]);
const missing = () =>
  new HttpError(404, '접근 가능한 항목을 찾을 수 없습니다.');
const conflict = () =>
  new HttpError(409, '라벨이 변경됐습니다. 새로고침 후 다시 시도하세요.');
function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const p = schema.safeParse(input);
  if (!p.success)
    throw new HttpError(400, '라벨 이름과 입력 내용을 확인하세요.');
  return p.data;
}
async function teamTrail(db: pg.PoolClient, space: number, item: string) {
  const result = await db.query(
    'WITH RECURSIVE chain AS (SELECT a.artcl_idntfr id,a.up_artcl_idntfr parent,ARRAY[a.artcl_idntfr] ids FROM doc_artcl a WHERE a.doc_space_idntfr=$1 AND a.artcl_idntfr=$2 AND a.del_grp_idntfr IS NULL AND ' +
      storageOwnedBy('a.storage_id', '$1') +
      ' UNION ALL SELECT a.artcl_idntfr,a.up_artcl_idntfr,a.artcl_idntfr||c.ids FROM chain c JOIN doc_artcl a ON a.artcl_idntfr=c.parent WHERE a.doc_space_idntfr=$1 AND a.del_grp_idntfr IS NULL AND a.s3_objt_key IS NULL AND NOT a.artcl_idntfr=ANY(c.ids) AND ' +
      storageOwnedBy('a.storage_id', '$1') +
      ') SELECT ids FROM chain WHERE parent IS NULL',
    [space, item],
  );
  if (!result.rowCount) throw missing();
  return result.rows[0].ids as string[];
}
// Only enrich rows already authorized by the folder listing. Never request
// remote metadata once per row just to render the label chips.
export async function attachLabelIds(
  db: pg.Pool,
  space: number | null,
  items: { id: string; labelIds?: string[] }[],
  drive?: string,
) {
  if (!space || !items.length) return;
  const ids = items.map((x) => x.id);
  const { rows } = drive
    ? await db.query(
        'SELECT a.item_id,a.label_id FROM personal_item_label a JOIN drive_label l ON l.id=a.label_id WHERE l.space_id=$1 AND a.drive_id=$2 AND a.item_id=ANY($3::text[])',
        [space, drive, ids],
      )
    : await db.query(
        'SELECT item_id,label_id FROM team_item_label WHERE space_id=$1 AND item_id=ANY($2::uuid[])',
        [space, ids],
      );
  const map = new Map(items.map((x) => [x.id, x]));
  for (const row of rows) {
    const item = map.get(row.item_id);
    if (item) (item.labelIds ??= []).push(row.label_id);
  }
}

export function driveLabels(db: pg.Pool, personalTrail: PersonalTrail) {
  const router = express.Router();
  const user = (res: express.Response) => res.locals.user as Actor;
  async function access(tx: pg.PoolClient, u: Actor) {
    const {
      rows: [member],
    } = await tx.query(
      "SELECT m.team_role_cd role FROM doc_space_acs_authrt m JOIN user_acnt a USING(acnt_idntfr) WHERE m.acnt_idntfr=$1 AND m.doc_space_idntfr=$2 AND a.acnt_stts_cd='active'",
      [u.id, u.space_id],
    );
    if (!member) throw missing();
    return member.role as Actor['role'];
  }
  async function context(
    req: express.Request,
    res: express.Response,
    write: boolean,
  ) {
    const u = user(res),
      space = u.space_id,
      t = parse(target, req.query);
    const change = write
      ? parse(
          z
            .object({
              id: z.uuid(),
              assigned: z.boolean(),
              revision: z.number().int().positive(),
            })
            .strict(),
          req.body,
        )
      : undefined;
    const privateIds =
      t.provider === 'team'
        ? null
        : await personalTrail(u.id, t.drive, t.root, t.item, t.provider);
    const result = await transaction(db, async (tx) => {
      if (write) await lockSpace(tx, space);
      const role = await access(tx, u);
      const ids = privateIds ?? (await teamTrail(tx, space, t.item));
      if (ids.at(-1) !== t.item) throw missing();
      const canAssign = t.provider !== 'team' || role !== 'viewer';
      if (t.provider !== 'team') {
        const valid = await tx.query(
          "SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND (root_id=$4 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$4::text))) FOR SHARE",
          [t.drive, u.id, t.provider, t.root],
        );
        if (!valid.rowCount || ids[0] !== t.root) throw missing();
      }
      if (change) {
        if (!canAssign) throw new HttpError(403, '라벨 지정 권한이 없습니다.');
        if (
          !(
            await tx.query(
              'SELECT 1 FROM drive_label WHERE id=$1 AND space_id=$2 AND revision=$3',
              [change.id, space, change.revision],
            )
          ).rowCount
        )
          throw conflict();
        if (t.provider === 'team')
          await tx.query(
            change.assigned
              ? 'INSERT INTO team_item_label(item_id,label_id,space_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING'
              : 'DELETE FROM team_item_label WHERE item_id=$1 AND label_id=$2 AND space_id=$3',
            [t.item, change.id, space],
          );
        else
          await tx.query(
            change.assigned
              ? 'INSERT INTO personal_item_label(item_id,label_id,drive_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING'
              : 'DELETE FROM personal_item_label WHERE item_id=$1 AND label_id=$2 AND drive_id=$3',
            [t.item, change.id, t.drive],
          );
      }
      const { rows: labels } = await tx.query(
        'SELECT id,name,color,description,aliases,inherit,revision,coalesce(creator=$2,false) AS owned FROM drive_label WHERE space_id=$1 ORDER BY lower(name),id',
        [space, u.id],
      );
      const links =
        t.provider === 'team'
          ? await tx.query(
              'SELECT label_id,item_id FROM team_item_label WHERE space_id=$1 AND item_id=ANY($2::uuid[])',
              [space, ids],
            )
          : await tx.query(
              'SELECT label_id,item_id FROM personal_item_label WHERE drive_id=$1 AND item_id=ANY($2::text[])',
              [t.drive, ids],
            );
      // A binding resolves to its live folder. There is no separate copy to go stale.
      const svn =
        t.provider === 'team'
          ? (
              await tx.query(
                'SELECT folder_id,directory FROM svn_folder_policy WHERE space_id=$1 AND folder_id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],folder_id) DESC LIMIT 1',
                [space, ids],
              )
            ).rows[0]
          : t.provider === 'google'
            ? (
                await tx.query(
                  'SELECT folder_id,directory FROM google_svn_binding WHERE drive_id=$1 AND root_id=$2 AND folder_id=ANY($3::text[]) ORDER BY array_position($3::text[],folder_id) DESC LIMIT 1',
                  [t.drive, t.root, ids],
                )
              ).rows[0]
            : undefined;
      const byLabel = new Map<string, Set<string>>();
      for (const l of links.rows) {
        if (!byLabel.has(l.label_id)) byLabel.set(l.label_id, new Set());
        byLabel.get(l.label_id)!.add(l.item_id);
      }
      const at = svn ? ids.indexOf(svn.folder_id) : -1;
      return {
        canAssign,
        canCreate: role !== 'viewer',
        svn: svn ? { directory: svn.directory, folderId: svn.folder_id } : null,
        labels: labels.map(({ owned, ...l }) => {
          const sources = byLabel.get(l.id);
          const activeAt = (i: number) =>
            !!sources &&
            i >= 0 &&
            (sources.has(ids[i]) ||
              (l.inherit && ids.slice(0, i).some((id) => sources.has(id))));
          return {
            ...l,
            editable: role === 'admin' || (role === 'editor' && owned),
            direct: !!sources?.has(t.item),
            inherited:
              !!sources &&
              l.inherit &&
              ids.slice(0, -1).some((id) => sources.has(id)),
            svn: activeAt(at),
          };
        }),
      };
    });
    res.json(result);
  }
  router.get('/', (req, res) => context(req, res, false));
  router.post('/batch', async (req, res) => {
    const u = user(res),
      space = u.space_id,
      t = parse(target, req.query);
    const { items, labels } = parse(
      z
        .object({
          items: z
            .array(
              t.provider === 'team' ? z.uuid() : z.string().min(1).max(512),
            )
            .min(2)
            .max(100),
          labels: z
            .array(
              z
                .object({ id: z.uuid(), revision: z.number().int().positive() })
                .strict(),
            )
            .min(1)
            .max(20),
        })
        .strict(),
      req.body,
    );
    if (
      new Set(items).size !== items.length ||
      new Set(labels.map((l) => l.id)).size !== labels.length
    )
      throw new HttpError(400, '중복된 항목 또는 라벨입니다.');
    // Keep provider calls outside the transaction. A single invalid selection
    // must leave the entire batch unchanged.
    if (t.provider !== 'team') {
      await personalTrail(u.id, t.drive, t.root, t.item, t.provider, items);
    }
    const added = await transaction(db, async (tx) => {
      await lockSpace(tx, space);
      const role = await access(tx, u);
      if (t.provider === 'team') {
        if (role === 'viewer')
          throw new HttpError(403, '라벨 지정 권한이 없습니다.');
        await teamTrail(tx, space, t.item);
        const result = await tx.query(
          'SELECT artcl_idntfr FROM doc_artcl WHERE doc_space_idntfr=$1 AND up_artcl_idntfr=$2 AND artcl_idntfr=ANY($3::uuid[]) AND del_grp_idntfr IS NULL AND ' +
            storageOwnedBy('doc_artcl.storage_id', '$1') +
            ' FOR SHARE',
          [space, t.item, items],
        );
        if (result.rowCount !== items.length) throw missing();
      } else {
        const valid = await tx.query(
          "SELECT 1 FROM personal_drive_connection WHERE id=$1 AND account_id=$2 AND provider=$3 AND (root_id=$4 OR additional_roots @> jsonb_build_array(jsonb_build_object('id',$4::text))) FOR SHARE",
          [t.drive, u.id, t.provider, t.root],
        );
        if (!valid.rowCount) throw missing();
      }
      const ids = labels.map((l) => l.id);
      const live = await tx.query(
        'SELECT id,revision FROM drive_label WHERE space_id=$1 AND id=ANY($2::uuid[])',
        [space, ids],
      );
      if (
        labels.some(
          (l) =>
            !live.rows.some((x) => x.id === l.id && x.revision === l.revision),
        )
      )
        throw conflict();
      const done =
        t.provider === 'team'
          ? await tx.query(
              'INSERT INTO team_item_label(item_id,label_id,space_id) SELECT i,l,$3 FROM unnest($1::uuid[]) i CROSS JOIN unnest($2::uuid[]) l ON CONFLICT DO NOTHING',
              [items, ids, space],
            )
          : await tx.query(
              'INSERT INTO personal_item_label(item_id,label_id,drive_id) SELECT i,l,$3 FROM unnest($1::text[]) i CROSS JOIN unnest($2::uuid[]) l ON CONFLICT DO NOTHING',
              [items, ids, t.drive],
            );
      return done.rowCount;
    });
    res.json({ items: items.length, added });
  });
  router.put('/assignment', (req, res) => context(req, res, true));
  async function definition(req: express.Request, res: express.Response) {
    const u = user(res),
      space = u.space_id;
    const id = req.params.id ? parse(z.uuid(), req.params.id) : null;
    const revision = id
      ? parse(z.number().int().positive(), req.body?.revision)
      : null;
    const data =
      req.method === 'DELETE' ? null : parse(fields, req.body?.label);
    try {
      const saved = await transaction(db, async (tx) => {
        await lockSpace(tx, space);
        const role = await access(tx, u);
        if (role === 'viewer')
          throw new HttpError(403, '공통 라벨 관리 권한이 없습니다.');
        if (id) {
          const {
            rows: [old],
          } = await tx.query(
            'SELECT creator,revision FROM drive_label WHERE id=$1 AND space_id=$2',
            [id, space],
          );
          if (!old) throw missing();
          if (role !== 'admin' && old.creator !== u.id)
            throw new HttpError(
              403,
              '만든 사람 또는 팀 관리자가 변경할 수 있습니다.',
            );
          if (old.revision !== revision) throw conflict();
          if (!data) {
            await tx.query(
              'DELETE FROM drive_label WHERE id=$1 AND space_id=$2',
              [id, space],
            );
            return { id };
          }
        }
        if (!data) throw missing();
        const { name, color, description, inherit } = data;
        const aliases = [...new Set(data.aliases.filter((a) => a !== name))];
        const values = [space, name, color, description, inherit, aliases];
        const q = id
          ? await tx.query(
              'UPDATE drive_label SET name=$2,color=$3,description=$4,inherit=$5,aliases=$6,revision=revision+1 WHERE space_id=$1 AND id=$7 RETURNING id,revision',
              [...values, id],
            )
          : await tx.query(
              'INSERT INTO drive_label(space_id,name,color,description,inherit,aliases,creator) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,revision',
              [...values, u.id],
            );
        return q.rows[0];
      });
      res.json(saved);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new HttpError(409, '같은 이름의 라벨이 있습니다.');
      throw e;
    }
  }
  router.post('/', definition);
  router.put('/:id', definition);
  router.delete('/:id', definition);
  return router;
}
