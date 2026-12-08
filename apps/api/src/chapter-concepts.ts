import { catalogExcerpt, type CatalogPart } from './catalog-bibliography.js';
import { normalizeKeyword } from './catalog-types.js';

// Aliases aid lookup only after a chapter heading and its body support the concept.
const concepts = [
  ['암흑 물질','dark matter'], ['핵융합','nuclear fusion'], ['원자 구조','atomic structure'],
  ['쿼크','quark'], ['양자역학','quantum mechanics'], ['열역학','thermodynamics'],
  ['엔트로피','entropy'], ['프랙털','fractal'], ['외계 행성','exoplanet'], ['빅뱅','big bang'],
] as const;

// Match the whole subject. Extra qualifiers and comparison targets must reach semantic search.
export function explanationConcept(question: string) {
  const subject = normalizeKeyword(question).replace(/^cibo drive\s+/u,'')
    .replace(/[.!?。？！]+$/u,'').trim()
    .replace(/(?:에\s*(?:대한\s*내용을|대해(?:서)?)|(?:을|를))?\s*(?:확인(?:해서|하고)\s*)?(?:알려|설명해)\s*(?:줘|주세요)$/u,'').trim();
  return concepts.find(([label,english]) =>
    subject === label || subject === label.replaceAll(' ','') || subject === english)?.[0];
}

export const chapterConceptPattern = concepts.map(([label])=>label.replaceAll(' ','[[:space:]]*')).join('|');

export function chapterConcepts(rows: CatalogPart[], bookTitle: string) {
  const bySegment = new Map(rows.map(row=>[row.segment,row]));
  return concepts.flatMap(([label,english])=>{
    const term = new RegExp(label.replaceAll(' ','\\s*'),'u');
    for (const row of rows) {
      const heading = row.part.chapterTitle ?? '';
      if (!term.test(heading.normalize('NFC'))) continue;
      for (let offset = 0; offset <= 3; offset++) {
        const body = bySegment.get(row.segment + offset);
        if (!body || body.part.start > row.part.start + 1) break;
        const nextTitle = body.part.chapterTitle;
        if (body.part.start !== row.part.start && nextTitle && normalizeKeyword(nextTitle) !== normalizeKeyword(bookTitle) && !/^구간 \d+$/u.test(nextTitle)) break;
        const text = body.part.text;
        // A repeated heading alone does not establish a body citation.
        for (const match of text.matchAll(new RegExp(term.source,'gu'))) {
          const start = text.lastIndexOf('\n',match.index - 1) + 1;
          const line = text.slice(start).split('\n',1)[0].trim();
          if (line === heading.trim() || line === label || line.length < 16) continue;
          return [{label,heading,aliases:[normalizeKeyword(label).replaceAll(' ',''),english],
            evidence:[catalogExcerpt(body,match.index,match[0].length)]}];
        }
      }
    }
    return [];
  });
}
