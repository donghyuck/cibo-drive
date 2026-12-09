import { normalizeKeyword } from './catalog-types.js';
import type { Segment } from './passages.js';

const tokenPattern = /(?<![\p{L}\p{N}-])[\p{L}][\p{L}\p{N}-]{1,30}(?![\p{L}\p{N}-])/gu;
const sourceAddress = /(?:https?:\/\/|www\.)[^\s<>()]+|(?<![\p{L}\p{N}])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|sk|kr|info|me|cc|ru|to)\b[^\s<>()]*/giu;
const bookMatter = /^(?:목차|판권|저작권|책 소개|번역 후기|옮긴이의 말|역자 후기|작가 소개|후기|차례|copyright|all rights reserved|table of contents|contents|title page|about the author|translator('s)? note|bibliography|references|afterword)[\s.·]*$/iu;
const imprintLine = /^(?:저자|지은이|글쓴이|옮긴이|역자|번역|출판사|발행처|발행일|저작권|제작|저작권자|author|translated by|translator|publisher|copyright|isbn(?:-1[03])?)\s*(?::|：|©|\d{3})|^(?:©|all rights reserved\b)/iu;
const koreanParticle = /(?:으로부터|에게서|까지는|에서는|으로는|이라는|이라고|라는|라고|으로|에는|에서|에게|까지|부터|처럼|보다|하고|이랑|이라도|의|은|는|이|가|을|를|에|와|과|도|로)$/u;

const predicateEnding = /(?:합니다|하였다|했다|했다는|하는|한다|있다|있었다|없었다|되었다|되면서|했습니다|이며|이다|입니다)$/u;

const stopWords = new Set((
  '에서 에서는 었다 이었다 하게 함께 다시 들이 들은 ' +
  '그리고 때문에 있습니다 합니다 있다 있어 있는 대한 위한 통해 모든 사용 경우 해당 이러한 실제 다음 같은 여기 많이 없이 서로 여러 ' +
  '등 무엇 이에 하는 합니다 또는 수가 처럼 때문 이후 전에 만약 것과 것이다 그런 이렇게 된다 입니다 했다 ' +
  '나는 내가 나의 나를 우리 우리가 우리의 우리는 그는 그가 그의 그를 그녀 그녀가 그녀는 그들 그들은 그러나 그런데 그래서 그래도 ' +
  '있었다 있었다고 있었고 있으면 없다 없었다 않는 않았다 싶었다 됩니다 말했다 말하고 모르는 같은 같았다 역시 언제 정말 조금 그냥 ' +
  '사람 사람들 사람마다 누군가 얘기 이야기 말 책 적 적이 예 예를 너무 하면 나면 보다 녀석 녀석들 것 것들 일 일들 ' +
  '가끔 먼저 언제나 아직 아무도 한번 한참 몇번 마치 어쩌면 정말로 그런가 싶다 때문에 물론 그리고 당연히 ' +
  '하고 하지 하지만 무슨 뭐니 뭐가 별로 아무 가지고 그러면 그러니까 아니야 그런데 어쨌든 아마 진짜 상당히 싶었는지 만약 어차피 ' +
  '거기 여기 어디 저기 어딘가 어느 어떤 하나 둘 셋 여러개 정도 식으로 가지 지금 당장 아무튼 뭔가 그것 이거 저것 ' +
  '거라고 들어 들었다 알고 알았다 싶다면 싶지 보지 아니 그랬다 모른다 어떡해 어떻게 거야 거예요 건지 ' +
  '생각 기분 머리 사실 마음 소리 시간 여자 남자 녀석 계집애 신경 무엇인가 이렇다 저렇다 ' +
  '번역 번역자 翻譯 翻訳 소개 후기 판권 저자 지은이 작가 옮긴이 출판 출판사 발행 서문 머리말 차례 목차 전자책 구간 ISBN ' +
  'the and with this from for that are was you your our their these those they them some which what when where while why ' +
  'not all can will would could should must have has had been being were then also such about more most one two three ' +
  'before after only each both into through other than any out first next same well may need might part page chapter without although during whether ' +
  'but how because since make makes made take took get gets got say said says look looked give gives gave come came goes going see seen knows tell told quite really just ' +
  'translation translated translator author publisher edition copyright introduction preface afterword contents ' +
  'epub pdf docx pptx txt md ebook'
).split(/\s+/u).map(normalizeKeyword));

export function keywordTitle(filename: string) {
  return filename.normalize('NFC')
    .replace(/\.[^.\s]+$/u,'')
    .replace(/\([^()]*\)|\[[^\[\]]*\]/gu,' ')
    .replace(sourceAddress,' ')
    .trim();
}

function headingKey(text: string) {
  return text.trim().replace(/^#{1,6}\s+/u,'').trim();
}

function keywordSource(part: Segment) {
  if (part.unit === 'page') {
    const koreanWords = part.text.match(/[가-힣]+/gu) ?? [];
    // Broken PDF text layers can split Korean words into isolated syllables.
    if (koreanWords.length >= 100 && koreanWords.filter(word=>word.length===1).length / koreanWords.length > .55)
      return '';
  }
  const opening = part.text.slice(0,300).split('\n',1)[0];
  if ((part.chapterTitle && bookMatter.test(headingKey(part.chapterTitle))) || bookMatter.test(headingKey(opening))) return '';
  return part.text.slice(0,6000);
}

function keywordLine(line: string) {
  const clean = headingKey(line);
  return !bookMatter.test(clean) && !imprintLine.test(clean);
}

export function keywordText(part: Segment) {
  return keywordSource(part).normalize('NFC').replace(sourceAddress,' ')
    .split(/\r?\n/u).filter(keywordLine).join('\n');
}

// Keep original UTF-16 offsets so matches can be cited in the source segment.
export function keywordEvidenceText(part: Segment) {
  return keywordSource(part).replace(sourceAddress, value=>' '.repeat(value.length))
    .split('\n').map(line=>keywordLine(line) ? line : ' '.repeat(line.length)).join('\n');
}

export function keywordSampleIndices(total: number, limit = 10) {
  if (total <= limit) return Array.from({length:total},(_,index)=>index);
  // Prefer evenly spaced body sections, away from the cover and publisher's back matter.
  return Array.from({length:limit},(_,index)=>Math.floor((total-1)*(index+1)/(limit+1)));
}

type Candidate = {label: string; count: number; samples: number; lastSample: number; heading: boolean};

export function extractKeywords(
  filename: string,
  parts: Segment[],
  samples: string[],
  topics: string[],
  terms: string[],
  book: boolean,
  preferTopics = false,
) {
  const keywords = new Map<string,string>();
  function add(label: string) {
    const key = normalizeKeyword(label);
    if (key && key.length<=48 && !stopWords.has(key) && keywords.size<8 && !keywords.has(key)) keywords.set(key,label);
  }
  for (const label of topics) add(label);
  for (const term of terms) {
    // Operators can explicitly register a phrase, even if it occurs in the title.
    if (!bookMatter.test(term) && !imprintLine.test(term)) add(term);
  }
  if (preferTopics) return [...keywords.values()];

  const identity = new Set<string>();
  function excludeName(text: string) {
    for (const match of text.normalize('NFC').replace(sourceAddress,' ').matchAll(tokenPattern)) {
      const key = normalizeKeyword(match[0]);
      identity.add(key);
      if (/^[가-힣]{4,}$/u.test(key)) identity.add(key.replace(koreanParticle,''));
    }
  }
  // A document title and its author are already present as metadata.
  excludeName(filename.replace(/\.[^.\s]+$/u,''));
  for (const part of parts) {
    if (part.author) excludeName(part.author);
    if (part.documentTitle) excludeName(part.documentTitle);
  }

  const observed = new Set(samples.flatMap(sample=>[...sample.matchAll(tokenPattern)].map(match=>normalizeKeyword(match[0]))));
  const endings = new Map<string,number>();
  for (const token of observed) {
    if (!/^[가-힣]{3,}$/u.test(token)) continue;
    const base = token.replace(koreanParticle,'');
    if (base!==token && base.length>=2) endings.set(base,(endings.get(base) ?? 0)+1);
  }
  function canonicalLabel(token: string) {
    const key = normalizeKeyword(token);
    if (/^[가-힣]{3,}$/u.test(key)) {
      const base = key.replace(koreanParticle,'');
      // Require a written stem or two observed forms before stripping a particle.
      if (base!==key && base.length>=2 && (observed.has(base) || (endings.get(base) ?? 0)>=2)) return base;
    }
    return token;
  }
  function usable(token: string) {
    const key = normalizeKeyword(token);
    const stem = /^[가-힣]+$/u.test(key) ? key.replace(koreanParticle,'') : key;
    return key.length>=2 && key.length<=48 && !stopWords.has(key) && !stopWords.has(stem) &&
      !identity.has(key) && !identity.has(stem) && !predicateEnding.test(key);
  }

  const headings = new Set(parts.flatMap(part=>{
    const text = headingKey(part.chapterTitle ?? '');
    if (!text || bookMatter.test(text)) return [];
    return [...text.matchAll(tokenPattern)].map(match=>normalizeKeyword(canonicalLabel(match[0])));
  }));
  const candidates = new Map<string,Candidate>();
  function count(label: string,sample: number) {
    if (!usable(label)) return;
    const key=normalizeKeyword(label);
    const entry=candidates.get(key);
    if (entry) {
      entry.count++;
      if (entry.lastSample!==sample) {
        entry.samples++;
        entry.lastSample=sample;
      }
    } else candidates.set(key,{label,count:1,samples:1,lastSample:sample,heading:headings.has(key)});
  }
  samples.forEach((sample,index)=>{
    const tokens = [...sample.matchAll(tokenPattern)].map(match=>({
      raw:match[0], label:canonicalLabel(match[0]), index:match.index,
    }));
    for (const [position,word] of tokens.entries()) {
      count(word.label,index);
      const next = tokens[position+1];
      if (next && usable(word.label) && usable(next.label) &&
          /^[ \t]+$/u.test(sample.slice(word.index+word.raw.length,next.index))) {
        count(word.label+' '+next.label,index);
      }
    }
  });
  const score = (item: Candidate) => 4*item.samples+Math.min(item.count,6)+(item.heading ? 2 : 0)+(item.label.includes(' ') ? 3 : 0);
  const ranked = [...candidates.values()]
    .filter(item=>{
      if (!book) return item.samples>1 || item.count>=3 || (item.heading && item.count>=2);
      if (item.samples<2) return false;
      const key = normalizeKeyword(item.label);
      // In narrative text, repeated Korean dialogue words look frequent without acting as nouns.
      return !/^[가-힣]+$/u.test(key) || endings.has(key);
    })
    .sort((a,b)=>score(b)-score(a) || a.label.localeCompare(b.label,'ko'));

  for (const item of ranked) {
    if (keywords.size>=8) break;
    const key = normalizeKeyword(item.label);
    if ([...keywords.keys()].some(previous=>previous.split(' ').includes(key))) continue;
    add(item.label);
  }
  return [...keywords.values()];
}
