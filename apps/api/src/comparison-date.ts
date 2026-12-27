import type pg from 'pg';
import { aiTree } from './drive-reads.js';
import { questionTerms, tokenAccess } from './evidence-search.js';
import {
  filenameRule,
  resolveComparisonTargets,
} from './comparison-support.js';

type Targets = Awaited<ReturnType<typeof resolveComparisonTargets>>;
type Candidate = NonNullable<Targets[number]['candidates']>[number];
const dateTokens =
  /(?<!\d)(?:\d{4}(?:[.\/_-]|년\s*)\d{1,2}(?:[.\/_-]|월\s*)\d{1,2}일?|\d{8})(?!\d)/gu;
const generic = new Set([
  '보고서',
  '점검일',
  '유지보수',
  '점검내역',
  '시스템',
  '자료',
  '문서',
  '백업',
  '보관',
  '보고',
  '기간',
  'report',
  'system',
  'maintenance',
  'backup',
  'pdf',
  'docx',
  'xlsx',
  'pptx',
]);

// A single calendar date and a separate title clue can distinguish otherwise
// identical monthly reports. Never infer a date from an invalid day or a range.
export function datedClues(question: string, hints: string[] = []) {
  const value = [question, ...hints].join(' ').normalize('NFC');
  const tokens = [...value.matchAll(dateTokens)].map((m) => m[0]);
  const dates = tokens.map(filenameRule);
  const patterns = new Set(
    dates.map((d) => (d && 'pattern' in d ? d.pattern : undefined)),
  );
  const [pattern] = patterns;
  if (!pattern || patterns.size !== 1) return;
  const words = questionTerms(value.replace(dateTokens, ' ')).filter(
    (t) => !generic.has(t) && !/^\d+$/.test(t),
  );
  return { pattern, words, date: tokens[0] };
}

export async function preferDatedTargets(
  db: pg.Pool,
  space: number,
  hash: string,
  targets: Targets,
  questions: string[],
  terms: (string[] | undefined)[],
) {
  const clues = questions.map((q, i) => datedClues(q, terms[i]));
  // When many editions match, rerun the authorized selector with all of
  // the original constraints plus the explicit date, not just the first six.
  const narrowed = targets.map((t, i) => {
    const clue = clues[i],
      original = terms[i];
    return t.status === 'ambiguous_filename_match' &&
      t.moreCandidates &&
      clue &&
      original
      ? { filenameTerms: [...new Set([...original, clue.date])] }
      : null;
  });
  if (narrowed.some(Boolean)) {
    const exact = await resolveComparisonTargets(db, space, hash, narrowed);
    targets = targets.map((t, i) =>
      narrowed[i] && exact[i].candidates?.length ? exact[i] : t,
    );
  }
  const requests = targets.flatMap((t, index) => {
    const clue = clues[index];
    if (
      !clue ||
      !clue.words.length ||
      t.status === 'specified' ||
      t.status === 'specified_title' ||
      t.status.startsWith('title_') ||
      t.status === 'unique_filename_match'
    )
      return [];
    // Never narrow to a truncated candidate list, or silently substitute a
    // different edition for an explicitly requested version.
    if (
      t.moreCandidates ||
      /(?:^|[^a-z0-9])v(?:er)?\s*\d/i.test(
        [questions[index], ...(terms[index] ?? [])].join(' '),
      )
    )
      return [];
    const ids = t.candidates?.map((c) => c.fileId);
    return [{ ...clue, index, ids: ids?.length ? ids : null }];
  });
  if (!requests.length) return targets;
  const { rows } = await db.query<Candidate & { idx: number }>(
    aiTree +
      `,
  permitted AS (${tokenAccess('$3')})
  SELECT q.index AS idx, t.* FROM jsonb_to_recordset($2::jsonb)
    q(index int,pattern text,words text[],ids uuid[])
  CROSS JOIN LATERAL (
    SELECT f.artcl_idntfr AS "fileId", f.artcl_nm AS name, f.path,
      f.cn_ver_no AS revision, f.storage_id AS "storageId", f.reg_dt AS "registeredAt"
    FROM tree f WHERE f.s3_objt_key IS NOT NULL
      AND EXISTS(SELECT FROM permitted WHERE member IS NOT NULL AND status='active' AND space=$1)
      AND (q.ids IS NULL OR f.artcl_idntfr=ANY(q.ids))
      AND f.artcl_nm ~ q.pattern
      AND EXISTS (SELECT FROM unnest(q.words) w WHERE
        strpos(lower(normalize(f.artcl_nm,NFC)),w)>0)
    ORDER BY f.artcl_idntfr LIMIT 7
  ) t`,
    [space, JSON.stringify(requests), hash],
  );
  return targets.map((target, i) => {
    const candidates = rows
      .filter((r) => r.idx === i)
      .map(({ idx, ...c }) => c);
    if (candidates.length === 1)
      return {
        status: 'unique_filename_match' as const,
        fileId: candidates[0].fileId,
        expectedRevision: candidates[0].revision,
        candidates,
      };
    if (candidates.length > 1 && candidates.length <= 6)
      return {
        status: 'ambiguous_filename_match' as const,
        candidates,
        moreCandidates: false,
      };
    return target;
  });
}
