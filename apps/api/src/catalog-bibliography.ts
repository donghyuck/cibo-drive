import type { Segment } from './passages.js';

export type CatalogPart = { segment: number; part: Segment };
export type CatalogEvidence = {
  segment: number; offset: number; text: string; unit: Segment['unit']; start: number;
};

// SQL only shortlists source sections. The parser checks context and check digits.
export const isbnSectionPattern = 'ISBN|97[89][[:space:]‐‑‒–—−-]*[0-9]|[0-9]{1,5}[-‐‑‒–—−][0-9]{2,7}[-‐‑‒–—−][0-9]+[-‐‑‒–—−][0-9X]';
const isbnPattern = /(?<![0-9])(?:(e?ISBN)(?:[- ](?:10|13))?[ \t:：│=]*|(?=97[89]|[0-9]{1,5}[-‐‑‒–—−]))((?:97[89][ \t‐‑‒–—−-]*(?:[0-9][ \t‐‑‒–—−-]*){9}[0-9])|(?:[0-9][ \t‐‑‒–—−-]*){9}[0-9Xx])(?![0-9Xx‐‑‒–—−-])/giu;
const editionMarker = /^(?:e[ -]?pub|pdf|print|paperback|hardcover)\b|^(?:전자책|전자북|종이책|인쇄본)/iu;

function validIsbn(digits: string) {
  if (digits.length === 13) {
    return /^97[89]/.test(digits) &&
      [...digits].reduce((sum,n,i)=>sum + Number(n) * (i % 2 ? 3 : 1),0) % 10 === 0;
  }
  return [...digits].reduce((sum,n,i)=>sum + (n === 'X' ? 10 : Number(n)) * (10 - i),0) % 11 === 0;
}

export function normalizedIsbn(raw: string) {
  const value = raw.trim().replace(/^(?:urn:isbn:|e?ISBN(?:[- ](?:10|13))?\s*[:：]?\s*)/iu,'');
  const compact = (s:string) => s.replace(/[ \t‐‑‒–—−-]/gu,'').toUpperCase();
  let digits = compact(value);
  if (!/^(?:\d{9}[\dX]|\d{13})$/.test(digits)) digits = compact(value.replace(/(?:\s+\d{5}|\s*\(\d{5}\))$/u,''));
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
    /^(?:지은이|저자|translated by|author)\b|^(?:지은이|저자|엮은이|옮긴이)(?=[\s│:：])/iu,
    /^(?:펴낸\s*곳|출판사|발행처)(?=[\s│:：])|^(?:published by|publisher)\b/iu,
    /^(?:전자책 발행|초판|펴낸날|발행일)(?=[\s│:：])|^copyright\b/iu,
  ];
  const markerCount = markers.filter(marker=>lines.some(line=>marker.test(line.trim()))).length;
  return markerCount >= 2 || (part.unit === 'page' && markerCount >= 1 &&
    /판\s*권[^\r\n]{0,100}지\s*은\s*이/u.test(part.text));
}

type IsbnRole = 'epub'|'pdf'|'electronic'|'print'|'original'|'reference'|'unspecified';

function numberRole(before:string, after:string, label:string|undefined, heading:string):IsbnRole {
  if (/참고문헌|bibliography|references/iu.test(heading) || /참고 자료|참고문헌|see also|^\s*\[\d+\]/iu.test(before)) return 'reference';
  if (/(?:translation|English edition) of|원서|원저|원본 도서/iu.test(before)) return 'original';
  const prefix = before.match(/(전자책|전자북|종이책|인쇄본|epub|pdf|print)\s*$/iu)?.[1];
  const following = after.replace(/^\s*(?:\(?\d{5}\)?\s*)?[(（[]?\s*/u,'');
  const suffix = /^(?:전자책|전자북)\s*(?:정가|가격|발행)/u.test(following) ? undefined : following.match(editionMarker)?.[0];
  const marker = (prefix ?? suffix ?? '').toLowerCase().replace(/[ -]/g,'');
  if (marker==='epub' || marker==='pdf') return marker;
  if (/종이책|인쇄본|print|paperback|hardcover/iu.test(marker)) return 'print';
  if (label?.toLowerCase()==='eisbn' || /^전자/u.test(marker)) return 'electronic';
  return 'unspecified';
}

export function editionIsbn(parts: CatalogPart[], format: 'epub'|'pdf', embeddedIsbns: string[] = [], packageCandidates: string[] = []) {
  const strong = new Set<string>(), weak = new Set<string>(), supported = new Set<string>();
  const citations = new Map<string,CatalogEvidence>();
  const observations = new Map<string,{isbn:string;role:IsbnRole;evidence:CatalogEvidence}>();
  const excluded = new Set<string>();
  for (const source of parts) {
    const {text,chapterTitle='',href=''} = source.part;
    const imprint = hasImprint(source) || /(?:^|\/)(?:copyright|rights|colophon)[-_.]/iu.test(href);
    const referenceList = !imprint && (text.match(/^\s*\[\d+\]/gmu)?.length ?? 0)>=2;
    // EPUB extraction may put each inline span on its own line. Keep every
    // character position intact so evidence still addresses the original text.
    const searchable = text.replace(/[\r\n]/gu,' ');
    for (const match of searchable.matchAll(isbnPattern)) {
      const isbn = normalizedIsbn(match[2]);
      if (!isbn) continue;
      const before = text.slice(text.lastIndexOf('\n',match.index-1)+1,match.index);
      const after = text.slice(match.index+match[0].length).split('\n',1)[0];
      const standalone = /^\s*$/u.test(before) && /^\s*(?:\d{5}|\[LSI\])?\s*$/iu.test(after);
      if (!match[1]) {
        if (!standalone && !imprint) continue;
        if (match[2].replace(/[^0-9Xx]/g,'').length===10 &&
          !(standalone && /^\d{1,5}[-‐‑‒–—−]\d+[-‐‑‒–—−]\d+[-‐‑‒–—−][0-9Xx]$/u.test(match[2]))) continue;
      }
      const context = searchable.slice(Math.max(0,match.index-160),match.index).split(/\bISBN/iu).pop() ?? before;
      const translation = /(?:translation|English edition) of [^.!?]{0,100}$/iu.test(context);
      const convertedPrint = /(?:초판|종이책).{0,16}(?:쇄본|인쇄본).{0,16}(?:epub|전자책)/iu.test(after);
      const role = translation ? 'original' : referenceList ? 'reference' :
        convertedPrint ? 'print' : numberRole(before,after,match[1],chapterTitle);
      const evidence = catalogExcerpt(source,match.index,match[0].length,45);
      const observationKey = role+':'+isbn;
      if (!observations.has(observationKey)) observations.set(observationKey,{isbn,role,evidence});
      if (role==='reference' || role==='original' || role==='print' || (role==='epub' || role==='pdf') && role!==format) {
        excluded.add(isbn);
        continue;
      }
      const ownNumber = imprint || (!match[1] && standalone) || /errata[^\s]*[?&]$/iu.test(before);
      if (ownNumber) strong.add(isbn);
      else weak.add(isbn);
      if (imprint && (role===format || role==='electronic' && format==='epub')) {
        supported.add(isbn);
        citations.set(isbn,evidence);
      }
    }
  }
  const explicit = embeddedIsbns.map(normalizedIsbn).filter((s):s is string=>!!s);
  const generic = packageCandidates.map(normalizedIsbn).filter((id):id is string=>!!id);
  const candidates = new Set(strong.size || explicit.length || generic.length ? strong : weak);
  for (const id of [...explicit,...generic]) {
    if (!excluded.has(id)) candidates.add(id);
  }
  const packageEvidence = explicit.filter(id=>!excluded.has(id));
  // Treat a conflicting package and imprint as unresolved, not as two editions to merge.
  const conflict = format==='epub' && packageEvidence.some(id=>
    strong.size>0 && !strong.has(id) || !supported.has(id) && [...strong].some(other=>other!==id));
  if (format==='epub') for (const id of packageEvidence) supported.add(id);
  const [only] = supported;
  const isbn = !conflict && supported.size===1 && !excluded.has(only) ? only : null;
  const evidence = isbn ? citations.get(isbn) ?? null : null;
  return {isbn,evidence,isbnSource:isbn ? evidence ? 'imprint' as const : 'epubMetadata' as const : null,
    candidates:[...candidates],...(observations.size ? {isbnObservations:[...observations.values()]} : {})};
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
