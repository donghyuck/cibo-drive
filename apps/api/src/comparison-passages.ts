import type pg from 'pg';
import { transaction } from './drive-db.js';

// A tocPath on an EPUB passage locates a real chapter. Inspect the text
// instead, and preserve passages that contain both navigation and prose.
export const navigationPattern = [
  String.raw`(^|\n)[[:blank:]#]*(목[[:blank:]]*차|차[[:blank:]]*례|table of contents|contents|toc)[[:blank:]#]*(\r?\n|$)`,
  String.raw`[.·…]{3,}[[:blank:]]*[[:digit:]]+[[:blank:]]*(\r?\n|$)`,
  String.raw`(^|\n)[[:blank:]]*[-*+]?[[:blank:]]*\[[^]\n]+\]\(#[^)\n]+\)[[:blank:]]*(\r?\n|$)`,
  String.raw`(^|\n)[[:blank:]]*[0-9]+\.[0-9]+(\.[0-9]+)*\.?[[:blank:]]+[^\n]{1,75}\n[[:blank:]]*[0-9]+\.[0-9]+(\.[0-9]+)*\.?[[:blank:]]+[^\n]{1,75}(\n|$)`,
].join('|');
export const prosePattern = String.raw`(^|\n)[^#\n][^\n]{16,}[.!?。？！][[:blank:]]*(\r?\n|$)`;

export async function materializeComparisonPassages(db: pg.Pool) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } = await client.query<{ id: string }>(`
      SELECT t.artcl_idntfr AS id FROM doc_artcl_txt t
      JOIN doc_artcl a USING (artcl_idntfr)
      WHERE NOT t.cmp_sctn_ready AND t.prcs_stts_cd='ready'
        AND t.srch_sctn_list IS NOT NULL AND a.del_grp_idntfr IS NULL
      ORDER BY t.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED
    `);
    if (!job) {
      // Backfill earlier installations in small batches alongside the extraction worker.
      const backfill = await client.query(`
        WITH batch AS (
          SELECT artcl_idntfr,sctn_sn FROM doc_cmp_sctn
          WHERE search_body IS NULL AND passage->>'text' IS NOT NULL
          ORDER BY artcl_idntfr,sctn_sn LIMIT 128 FOR UPDATE SKIP LOCKED
        )
        UPDATE doc_cmp_sctn s SET search_body=lower(normalize(s.passage->>'text',NFC))
        FROM batch WHERE (s.artcl_idntfr,s.sctn_sn)=(batch.artcl_idntfr,batch.sctn_sn)
      `);
      return Boolean(backfill.rowCount);
    }
    await client.query(
      `
      INSERT INTO doc_cmp_sctn (artcl_idntfr,sctn_sn,unit,start_pos,passage,navigation)
      SELECT t.artcl_idntfr,(p.ordinality-1)::int,p.value->>'unit',p.value->>'start',
        p.value,((p.value->>'text') COLLATE "C" ~* $2 AND (p.value->>'text') COLLATE "C" !~ $3)
      FROM doc_artcl_txt t CROSS JOIN LATERAL jsonb_array_elements(t.srch_sctn_list) WITH ORDINALITY p
      WHERE t.artcl_idntfr=$1
    `,
      [job.id, navigationPattern, prosePattern],
    );
    await client.query(
      'UPDATE doc_artcl_txt SET cmp_sctn_ready=true WHERE artcl_idntfr=$1',
      [job.id],
    );
    return true;
  });
}
