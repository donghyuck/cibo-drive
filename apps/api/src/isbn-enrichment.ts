import type pg from 'pg';
import { z } from 'zod';
import { editionIsbn, hasImprint, normalizedIsbn, catalogExcerpt, type CatalogPart } from './catalog-bibliography.js';

export type IsbnRecord = {
  provider: '국립중앙도서관' | 'Open Library'; isbn: string; title: string;
  author: string | null; publisher: string | null; subjects: string[]; kdc?: string;
  format?: string; url: string;
};
export type IsbnLookup = (isbn:string, tx:pg.PoolClient, signal?:AbortSignal) => Promise<IsbnRecord | null>;
const clean = (s?:string) => s?.normalize('NFC').trim().replace(/\s+/gu,' ') || null;
const key = (s:string) => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
const text = z.string().optional();
const names = z.array(z.object({name:z.string()})).optional();
const nl = z.object({docs:z.array(z.object({EA_ISBN:z.string(),TITLE:z.string(),AUTHOR:text,PUBLISHER:text,
  KDC:text,SUBJECT:text,EBOOK_YN:text,FORM:text,FORM_DETAIL:text}))});
const library = z.record(z.string(),z.object({title:z.string(),authors:names,publishers:names,subjects:names,
  identifiers:z.object({isbn_13:z.array(z.string()).optional(),isbn_10:z.array(z.string()).optional()}).optional()}));

async function queryRecord(provider:IsbnRecord['provider'],isbn:string,signal:AbortSignal):Promise<IsbnRecord|null> {
  const national = provider === '국립중앙도서관';
  const url = new URL(national ? 'https://www.nl.go.kr/seoji/SearchApi.do' : 'https://openlibrary.org/api/books');
  url.search = national ? new URLSearchParams({cert_key:process.env.CIBO_NL_ISBN_KEY!,isbn,result_style:'json',page_no:'1',page_size:'5'}).toString()
    : new URLSearchParams({bibkeys:'ISBN:'+isbn,format:'json',jscmd:'data'}).toString();
  const response = await fetch(url,{signal,redirect:'error',headers:{'User-Agent':'CiboDrive ISBN enrichment/1.0'}});
  if (!response.ok) throw new Error('ISBN provider unavailable');
  const json:unknown = await response.json();
  if (national) {
    const row = nl.parse(json).docs.find(row=>row.EA_ISBN.replace(/[\s-]/g,'')===isbn);
    if (!row || !clean(row.TITLE)) return null;
    return {provider,isbn,title:clean(row.TITLE)!,author:clean(row.AUTHOR),publisher:clean(row.PUBLISHER),
      subjects:(row.SUBJECT ?? '').split(/[;,|]/u).map(s=>s.trim()).filter(s=>s.length>=2 && s.length<=48 && !/^\d+$/u.test(s)).slice(0,16),
      kdc:clean(row.KDC) ?? undefined,format:[row.EBOOK_YN==='Y'?'전자책':row.EBOOK_YN==='N'?'종이책':'',row.FORM,row.FORM_DETAIL].filter(Boolean).join(' ') || undefined,
      url:'https://www.nl.go.kr/seoji/contents/S80100000000.do?schType=simple&schStr='+isbn};
  }
  const book = library.parse(json)['ISBN:'+isbn];
  const identifiers = [...(book?.identifiers?.isbn_13 ?? []),...(book?.identifiers?.isbn_10 ?? [])];
  if (!book || !identifiers.some(raw=>normalizedIsbn(raw)===isbn) || !clean(book.title)) return null;
  return {provider,isbn,title:clean(book.title)!,author:clean(book.authors?.map(x=>x.name).join(', ')),
    publisher:clean(book.publishers?.[0]?.name),subjects:(book.subjects??[]).map(x=>x.name.trim())
      .filter(s=>s.length>=2 && s.length<=48).slice(0,16),url:'https://openlibrary.org/isbn/'+isbn};
}

export const lookupIsbn:IsbnLookup = async (isbn,tx,signal) => {
  const providers:IsbnRecord['provider'][] = process.env.CIBO_NL_ISBN_KEY ? ['국립중앙도서관','Open Library'] : ['Open Library'];
  for (const provider of providers) {
    const {rows:[cached]} = await tx.query('SELECT record FROM catalog_isbn_lookup WHERE provider=$1 AND isbn=$2 AND expires_at>now()',[provider,isbn]);
    if (cached) { if (cached.record) return cached.record; continue; }
    let record:IsbnRecord|null;
    try {
      const timeout = AbortSignal.timeout(3500);
      record = await queryRecord(provider,isbn,signal ? AbortSignal.any([timeout,signal]) : timeout);
    } catch {
      if (signal?.aborted) return null;
      continue;
    }
    await tx.query(`INSERT INTO catalog_isbn_lookup VALUES($1,$2,$3,now()+$4::interval)
      ON CONFLICT(provider,isbn) DO UPDATE SET record=excluded.record,expires_at=excluded.expires_at`,
      [provider,isbn,record,record?'30 days':'1 day']);
    if (record) return record;
  }
  return null;
};

function matchesBook(record:IsbnRecord, title:string, author:string|null) {
  const t = key(title), r = key(record.title);
  if (t && r && t !== r && !(Math.min(t.length,r.length)>=5 && (t.startsWith(r)||r.startsWith(t)))) return false;
  if (author && record.author && !(key(record.author).includes(key(author)) || key(author).includes(key(record.author)))) return false;
  return true;
}

export function relatedBook(record:IsbnRecord,title:string,author:string|null) {
  return Boolean(key(title) && author && record.author && matchesBook(record,title,author));
}

// A title page and imprint can identify the published work even when the file
// is a scan and the external ISBN describes its print edition.
export function corroboratesWork(record:IsbnRecord, opening:CatalogPart[], imprint:CatalogPart[],
  author:string|null, format:'epub'|'pdf') {
  if (!record.publisher || !record.author || !author) return false;
  const authorKey = (name:string) => key(name.replace(/[,\s]+\d{4}[-–](?:\d{4})?$/u,''));
  if (authorKey(author) !== authorKey(record.author)) return false;
  const title = key(record.title), publisher = key(record.publisher);
  if (!title || !publisher) return false;
  const titlePage = opening.some(({part}) => {
    const lines = part.text.split(/\r?\n/u).map(key);
    return lines.includes(title) && lines.includes(publisher);
  });
  return titlePage && imprint.some(source => hasImprint(source) &&
    editionIsbn([source],format).candidates.includes(record.isbn));
}

export function matchesEdition(record:IsbnRecord, title:string, author:string|null, confirmed:boolean, format:string) {
  if (!matchesBook(record,title,author)) return false;
  if (record.format && /종이책|paperback|hardcover|오디오북/iu.test(record.format)) return false;
  if (record.format && (format==='epub' ? /\bpdf\b/i : /\bepub\b/i).test(record.format)) return false;
  return confirmed || Boolean(key(title) && author && record.author && record.format && /전자책|epub|pdf/iu.test(record.format));
}

// KDC class 800 includes both fiction and criticism, so it cannot establish a narrative genre.
export function nonfictionClass(kdc?:string) {
  if (!kdc || !/^\d{3}(?:\.\d+)?$/u.test(kdc) || kdc.startsWith('8')) return null;
  return ['총류','철학','종교','사회과학','자연과학','기술과학','예술','언어','','역사'][Number(kdc[0])];
}

export function supportedSubjects(subjects:string[],parts:CatalogPart[]) {
  return subjects.flatMap(label=>{
    const pattern = label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const matchText = new RegExp('(?<![a-z0-9])'+pattern+'(?![a-z0-9])','iu');
    for (const part of parts) {
      if (/판권|목차|참고문헌|copyright|bibliography|contents/i.test(part.part.chapterTitle??'')) continue;
      const match = matchText.exec(part.part.text);
      if (match) return [{label,evidence:[catalogExcerpt(part,match.index,match[0].length)]}];
    }
    return [];
  });
}
