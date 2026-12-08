import type { Segment } from './passages.js';

export type CatalogPart = { segment: number; part: Segment };
export type CatalogEvidence = {
  segment: number; offset: number; text: string; unit: Segment['unit']; start: number;
};

const isbnPattern = /\bISBN(?:[- ](?:10|13))?\s*[:：│]?\s*((?:\d[ \t-]*){12}\d|(?:\d[ \t-]*){9}[\dXx])(?![\dXx-])/giu;
const unlabeledIsbn13 = /(?<![\d-])(97[89](?:-\d+){4})(?![\d-])/gu;
const editionMarker = /\b(?:e[ -]?pub|pdf|hardcover|paperback|print)\b|전자책|전자출판|종이책|인쇄본/i;

function validIsbn(digits: string) {
  if (digits.length === 13) {
    return /^97[89]/.test(digits) &&
      [...digits].reduce((sum,n,i)=>sum + Number(n) * (i % 2 ? 3 : 1),0) % 10 === 0;
  }
  return [...digits].reduce((sum,n,i)=>sum + (n === 'X' ? 10 : Number(n)) * (10 - i),0) % 11 === 0;
}

export function normalizedIsbn(raw: string) {
  const digits = raw.replace(/^urn:isbn:/i,'').replace(/[ \t-]/g,'').toUpperCase();
  if (!/^(?:\d{9}[\dX]|\d{13})$/.test(digits) || !validIsbn(digits)) return null;
  if (digits.length === 13) return digits;
  const prefix = '978' + digits.slice(0,-1);
  const sum = [...prefix].reduce((total,n,i)=>total + Number(n) * (i % 2 ? 3 : 1),0);
  return prefix + (10 - sum % 10) % 10;
}

export function catalogExcerpt({segment,part}: CatalogPart, position: number, length: number, padding = 60): CatalogEvidence {
  let start = Math.max(0, position - padding);
  let end = Math.min(part.text.length, position + length + padding);
  if (/[\uDC00-\uDFFF]/u.test(part.text.charAt(start))) start--;
  if (/[\uDC00-\uDFFF]/u.test(part.text.charAt(end))) end++;
  return {segment,offset:Array.from(part.text.slice(0,start)).length,text:part.text.slice(start,end),unit:part.unit,start:part.start};
}

export function hasImprint({part}: CatalogPart) {
  const heading = part.chapterTitle?.trim() ?? '';
  if (/^(?:주|각주|참고문헌|참고 자료|bibliography|references|further reading)/iu.test(heading)) return false;
  if (/^(?:판권|저작권|copyright|imprint)(?:[\s.:-]|$)/iu.test(heading)) return true;
  const lines = part.text.split(/\r?\n/u);
  const markers = [
    /^(?:지은이|저자|translated by|author)\b|^(?:지은이|저자)(?=[\s│:：])/iu,
    /^(?:펴낸\s*곳|출판사|발행처)(?=[\s│:：])|^(?:published by|publisher)\b/iu,
    /^(?:전자책 발행|초판|펴낸날|발행일)(?=[\s│:：])|^copyright\b/iu,
  ];
  const markerCount = markers.filter(marker=>lines.some(line=>marker.test(line.trim()))).length;
  return markerCount >= 2 || (part.unit === 'page' && markerCount >= 1 &&
    /판\s*권[^\r\n]{0,100}지\s*은\s*이/u.test(part.text));
}

export function editionIsbn(parts: CatalogPart[], format: 'epub'|'pdf', embeddedIsbns: string[] = []) {
  const candidates = new Map<string,CatalogEvidence>();
  const values = new Set<string>();
  for (const source of parts) {
    const text = source.part.text;
    const imprint = hasImprint(source);
    // A damaged PDF text layer can corrupt the ISBN label. A valid number
    // from the imprint remains a candidate until the file format is explicit.
    if (format === 'pdf' && imprint) {
      for (const match of text.matchAll(unlabeledIsbn13)) {
        const isbn = normalizedIsbn(match[1]);
        if (isbn) values.add(isbn);
      }
    }
    for (const match of text.matchAll(isbnPattern)) {
      const isbn = normalizedIsbn(match[1]);
      if (!isbn) continue;
      values.add(isbn);
      const end = text.indexOf('\n',match.index);
      const after = text.slice(match.index + match[0].length,end < 0 ? undefined : end).split(/\bISBN\b/i,1)[0];
      const marker = after.match(editionMarker)?.[0].toLowerCase();
      const prefix = text.slice(text.lastIndexOf('\n',match.index - 1) + 1,match.index);
      if (imprint && !/참고|인용|reference|see also/iu.test(prefix) && marker && marker.replace(/[ -]/g,'') === format) {
        candidates.set(isbn,catalogExcerpt(source,match.index,match[0].length,35));
      }
    }
  }
  const embedded = new Set<string>();
  for (const raw of embeddedIsbns) {
    const isbn = normalizedIsbn(raw);
    if (isbn) embedded.add(isbn);
  }
  for (const isbn of embedded) values.add(isbn);
  const supported = new Set([...(format === 'epub' ? embedded : []),...candidates.keys()]);
  const isbn = supported.size === 1 ? supported.keys().next().value : undefined;
  const evidence = isbn ? candidates.get(isbn) ?? null : null;
  return {isbn:isbn ?? null,evidence,
    isbnSource:isbn ? evidence ? 'imprint' as const : 'epubMetadata' as const : null,
    candidates:[...values]};

}

const bookConcepts = [
  ['수학 원리', /수학\s*원리|Principia Mathematica/i],
  ['논리적 원자론', /논리적\s*원자론|logical atomism/i],
  ['논리주의', /논리주의|logicism/i],
  ['검색 증강 생성', /검색\s*증강\s*생성|retrieval[- ]augmented generation/i],
  ['전체주의', /전체주의|totalitarianism/i],
  ['악의 평범성', /악의\s*평범성|banality of evil/i],
  ['코드 품질', /코드의?\s*품질|code quality/i],
  ['코드 가독성', /코드의?\s*가독성|읽기\s*쉬운\s*코드|code readability/i],
] as const;

export const bibliographyConceptPattern = bookConcepts.map(([,pattern])=>pattern.source).join('|');

export function bookKeywordEvidence(parts: CatalogPart[]) {
  return bookConcepts.flatMap(([label,pattern])=>{
    const evidence = new Map<number,CatalogEvidence>();
    for (const source of parts) {
      if (/^(?:주|각주|참고문헌|색인|차례|목차|판권|index|contents|references|bibliography)$/iu.test(source.part.chapterTitle?.trim() ?? '')) continue;
      const match = source.part.text.match(pattern);
      if (match?.index !== undefined && !evidence.has(source.part.start))
        evidence.set(source.part.start,catalogExcerpt(source,match.index,match[0].length));
      if (evidence.size === 2) break;
    }
    return evidence.size === 2 ? [{label,evidence:[...evidence.values()]}] : [];
  });
}


function displayValue(value?: string | null) {
  return value?.normalize('NFC').replace(/\s+/gu,' ').trim() || null;
}

export function catalogAttribution(opening: CatalogPart[], isbnParts: CatalogPart[], embeddedPublisher?: string) {
  const embedded = opening.find(({part})=>part.documentTitle || part.author)?.part;
  const title = displayValue(embedded?.documentTitle);
  const imprintField = (pattern: RegExp) => {
    for (const source of isbnParts) {
      const {part} = source;
      if (!hasImprint(source) || !/\bISBN\b/i.test(part.text)) continue;
      const value = displayValue(part.text.normalize('NFC').match(pattern)?.[1]);
      if (value) return value;
    }
    return null;
  };
  const author = imprintField(/^\s*(?:지은이|저자)[ \t│:：]+([^\r\n]{1,120})/mu) ?? displayValue(embedded?.author);
  const publisher = imprintField(/^\s*(?:펴낸곳|펴낸\s*곳|출판사)[ \t│:：]+([^\r\n]{1,120})/mu);
  const translator = imprintField(/^\s*(?:옮긴이|역자)[ \t│:：]+([^\r\n]{1,120})/mu);
  const date = imprintField(/^\s*전자책[ \t]+(?:펴낸날|발행일)[ \t│:：]+([^\r\n]{1,60})/mu)
    ?.match(/^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일$/u);
  const iso = date && [date[1], date[2].padStart(2,'0'), date[3].padStart(2,'0')].join('-');
  const instant = iso ? new Date(iso+'T00:00:00Z') : null;
  return {
    ...(translator ? {translator} : {}),
    ...(iso && instant && Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(iso+'T') ? {ebookPublishedOn:iso} : {}),
    title: title && !/^(?:untitled\b|#<)/i.test(title) && !/\.pdf$/i.test(title) ? title : null,
    author: author && !/^\d+$/.test(author) && !/^[A-Z0-9]+_[A-Z0-9_]+$/.test(author) ? author : null,
    publisher: publisher ?? displayValue(opening[0]?.part.epubMetadata?.publisher ?? embeddedPublisher),
  };
}
