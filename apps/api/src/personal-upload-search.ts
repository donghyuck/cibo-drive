import type { Pool } from 'pg';

type UploadParent = { root_id: string; item_id: string; parent_id: string };
export type PersonalUploadMatch = Omit<UploadParent, 'parent_id'> & { connection_id: string; parent_id: string | null };

export const foldedName = (name: string) => name.normalize('NFC').toLowerCase();

export async function rememberPersonalUpload(
  db: Pool, connectionId: string, accountId: string, rootId: string, parentId: string, item: { id: string; name: string },
) {
  const result = await db.query(`UPDATE personal_drive_connection AS p
    SET recent_uploads = jsonb_build_array(jsonb_build_object(
      'root_id', $3::text, 'item_id', $4::text, 'folded_name', $5::text, 'parent_id', $6::text,
      'uploaded_at', statement_timestamp()
    )) || COALESCE((
      SELECT jsonb_agg(upload.entry ORDER BY upload.position)
      FROM jsonb_array_elements(p.recent_uploads) WITH ORDINALITY AS upload(entry, position)
      WHERE upload.entry->>'item_id' <> $4
        AND (upload.entry->>'uploaded_at')::timestamptz > statement_timestamp() - interval '7 days'
    ), '[]'::jsonb)
    WHERE p.id=$1 AND p.account_id=$2`,
  [connectionId, accountId, rootId, item.id, foldedName(item.name), parentId]);
  return result.rowCount === 1;
}

export async function rememberVerifiedUploadParents(db: Pool, connectionId: string, accountId: string, parents: UploadParent[]) {
  await db.query(`WITH unlocked AS (
      SELECT id FROM personal_drive_connection WHERE id=$1 AND account_id=$2 FOR UPDATE SKIP LOCKED
    )
    UPDATE personal_drive_connection AS p SET recent_uploads = (
      SELECT COALESCE(jsonb_agg(
        CASE WHEN verified.parent_id IS NULL THEN upload.entry
             ELSE jsonb_set(upload.entry, '{parent_id}', to_jsonb(verified.parent_id)) END
        ORDER BY upload.position), '[]'::jsonb)
      FROM jsonb_array_elements(p.recent_uploads) WITH ORDINALITY AS upload(entry, position)
      LEFT JOIN jsonb_to_recordset($3::jsonb) AS verified(root_id text, item_id text, parent_id text)
        ON upload.entry->>'root_id'=verified.root_id AND upload.entry->>'item_id'=verified.item_id
    ) WHERE p.id=(SELECT id FROM unlocked)`, [connectionId, accountId, JSON.stringify(parents)]);
}

export async function recentPersonalUploadMatches(db: Pool, accountId: string, nameQuery: string) {
  const { rows } = await db.query<PersonalUploadMatch>(`SELECT connection_id, root_id, item_id, parent_id
    FROM (
      SELECT p.id AS connection_id, upload.root_id, upload.item_id, upload.parent_id,
        row_number() OVER (PARTITION BY p.id, upload.root_id ORDER BY upload.uploaded_at DESC) AS rank
      FROM personal_drive_connection p
      JOIN user_acnt account ON account.acnt_idntfr=p.account_id AND account.acnt_stts_cd='active'
      CROSS JOIN LATERAL jsonb_to_recordset(p.recent_uploads)
        AS upload(root_id text, item_id text, folded_name text, uploaded_at timestamptz, parent_id text)
      WHERE p.account_id=$1 AND p.provider='onedrive' AND upload.uploaded_at > statement_timestamp() - interval '7 days'
        AND strpos(upload.folded_name, $2) > 0
        AND (upload.root_id=p.root_id OR p.additional_roots @> jsonb_build_array(jsonb_build_object('id', upload.root_id)))
    ) matches WHERE rank <= 20 ORDER BY connection_id, root_id, rank`, [accountId, nameQuery]);
  return rows;
}
