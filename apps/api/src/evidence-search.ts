import { catalogType, typesForFilter, type DocumentType } from './document-catalog.js';
import { epubSourceLabel } from './passages.js';
import type pg from 'pg';
import type { EmbeddingProvider } from './embeddings.js';
import { tree } from './drive-reads.js';

export const tokenAccess = (
  parameter: '$1' | '$4' | '$5',
) => `SELECT (t.wrt_aprv_yn AND a.role_cd IN ('admin','editor')) AS writable,t.edit_aprv_yn AS editable,t.trash_aprv_yn AS trashable,(t.oauth_clnt_id='cibo-chatgpt' AND t.frst_inq_dt IS NULL) AS first_chat_read,a.acnt_stts_cd AS status,t.doc_space_idntfr AS space,m.acnt_idntfr AS member
      FROM mcp_acs_tkn t JOIN user_acnt a USING(acnt_idntfr)
      LEFT JOIN doc_space_acs_authrt m ON m.acnt_idntfr=a.acnt_idntfr AND m.doc_space_idntfr=t.doc_space_idntfr
      WHERE t.tkn_sha256=${parameter} AND t.expry_dt>now() AND t.pkce_challenge IS NULL`;

const sessionAccess = `SELECT a.acnt_stts_cd AS status,m.doc_space_idntfr AS space,m.acnt_idntfr AS member
  FROM lgn_ssn s JOIN user_acnt a USING(acnt_idntfr)
  JOIN doc_space_acs_authrt m USING(acnt_idntfr)
  WHERE s.ssn_tkn_sha256=$5 AND s.expry_dt>now()`;

export type SourceRange = {
  unit: 'page' | 'chapter';
  start: number;
  end: number;
};

export function previewLink(
  origin: string,
  fileId: string,
  segment: number,
  offset = 0,
  length = 0,
  revision = 0,
  reader = false,
) {
  const url = new URL('/', origin);
  url.search = new URLSearchParams({
    file: fileId,
    segment: String(segment),
    offset: String(offset),
    length: String(length),
  }).toString();
  if (revision || reader) url.searchParams.set('revision', String(revision));
  if (reader) url.searchParams.set('read','1');
  return url.href;
}

// Keep identifiers such as CUDA separate from Korean case particles. Use only
// content-bearing terms; questions without any retain pure cosine ordering.
export function questionTerms(question: string) {
  const words =
    question
      .normalize('NFC')
      .toLowerCase()
      .match(/[가-힣]+|[a-z0-9]+/gu) ?? [];
  const terms = words
    .map((word) =>
      word.replace(
        /(?<=[가-힣]{2})(?:에서는|에서|에게|으로|에는|은|는|을|를|이|가|에|의|과|와|한)$/u,
        '',
      ),
    )
    .filter(
      (term) =>
        term.length > 1 &&
        ![
          '무엇',
          '무슨',
          '어떤',
          '어떻게',
          '왜',
          '이유',
          '인가요',
          '하나요',
          '알려줘',
          '하는',
          '대한',
        ].includes(term),
    );
  return [...new Set(terms)].slice(0, 16);
}

export async function searchPassages(
  db: pg.Pool,
  embeddings: EmbeddingProvider,
  origin: string,
  space: number,
  credential: { kind: 'web' | 'mcp'; hash: string },
  question: string,
  limit: number,
  fileId?: string,
  range?: SourceRange,
  filters: {documentType?:DocumentType;project?:string} = {},
) {
  const [vector] = await embeddings.embed([question], {
    space,
    purpose: credential.kind,
  });
  // Recheck the token after remote inference, in the same snapshot as the passages.
  const access = credential.kind === 'mcp' ? tokenAccess('$5') : sessionAccess;
  const { rows } = await db.query(
    tree +
      `,
        permitted AS (${access}), ranked AS (
          SELECT f.artcl_idntfr, f.cn_ver_no, f.artcl_nm, f.path, i.sctn_sn, sim.score,
            CASE WHEN cardinality($10::text[])=0 THEN sim.score
              ELSE 0.7*sim.score + 0.3*lex.matches/cardinality($10::text[]) END
              + CASE WHEN lex.identifier THEN 0.25 ELSE 0 END AS relevance
          FROM tree f JOIN doc_artcl_txt t USING(artcl_idntfr)
          JOIN doc_sctn_idx i USING(artcl_idntfr)
          CROSS JOIN LATERAL (
            SELECT sum(x::float8*y) / nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0) AS score
            FROM unnest(i.emb_vctr,$2::real[]) AS v(x,y)
          ) sim
          CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE strpos(lower(body),term)>0)::float8 AS matches,
              bool_or(term=ANY($11::text[]) AND term=ANY(regexp_split_to_array(lower(body),'[^a-z0-9]+'))) AS identifier
            FROM unnest($10::text[]) AS terms(term),
              LATERAL (SELECT normalize(t.srch_sctn_list->i.sctn_sn->>'text',NFC) AS body) source
          ) lex
          WHERE EXISTS (SELECT 1 FROM permitted WHERE status='active' AND member IS NOT NULL AND space=$1)
          AND t.idx_stts_cd='ready' AND t.prcs_stts_cd='ready' AND t.idx_mdl_nm=$3
          AND ($6::uuid IS NULL OR f.artcl_idntfr=$6)
          AND ($12::text[] IS NULL OR ${catalogType('f')}=ANY($12))
          AND ($13::text IS NULL OR lower(f.project_nm)=lower($13))
          AND ($7::text IS NULL OR (t.srch_sctn_list->i.sctn_sn->>'unit'=$7
            AND (t.srch_sctn_list->i.sctn_sn->>'start')::int BETWEEN $8 AND $9))
          AND f.s3_objt_key IS NOT NULL AND cardinality(i.emb_vctr)=cardinality($2::real[]) AND sim.score IS NOT NULL
          ORDER BY relevance DESC,sim.score DESC,f.artcl_idntfr,i.sctn_sn LIMIT $4
        )
        SELECT r.artcl_idntfr AS "fileId",r.artcl_nm AS name,r.path,r.score,r.relevance AS "rankScore",r.cn_ver_no AS revision,t.srch_sctn_list->r.sctn_sn AS passage
        FROM ranked r JOIN doc_artcl_txt t USING(artcl_idntfr)
        ORDER BY r.relevance DESC,r.score DESC,r.artcl_idntfr,r.sctn_sn`,
    [
      space,
      vector,
      embeddings.model,
      limit,
      credential.hash,
      fileId ?? null,
      range?.unit ?? null,
      range?.start ?? null,
      range?.end ?? null,
      questionTerms(question),
      [...new Set((question.match(/\b[A-Z][A-Z0-9]{2,}\b/g) ?? []).map(term=>term.toLowerCase()))].slice(0, 16),
      typesForFilter(filters.documentType),
      filters.project ?? null,
    ],
  );
  const results = rows.map(({ passage, ...file }) => ({
    ...file,
    ...passage,
    ...(passage.unit === 'chapter' && {
      sourceLabel: epubSourceLabel(passage),
    }),
    previewUrl: previewLink(
      origin,
      file.fileId,
      passage.segment,
      passage.offset,
      Array.from(passage.text).length,
      file.revision,
      /\.md$/i.test(file.name),
    ),
    downloadUrl: new URL('/api/files/' + file.fileId, origin).href,
  }));
  // Index groups into the original ranked list so MCP clients can cite every
  // passage independently without receiving a second copy of document text.
  const groups = new Map<string, number[]>();
  results.forEach((hit, index) => {
    const unit =
      hit.unit === 'chapter' || hit.unit === 'page' ? hit.start : hit.segment;
    const key = JSON.stringify([hit.fileId, hit.revision, hit.unit, unit]);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  return results.length
    ? { results, groups: [...groups.values()] }
    : { results };
}
