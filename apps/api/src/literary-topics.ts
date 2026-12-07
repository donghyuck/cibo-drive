import { keywordEvidenceText } from './catalog-keywords.js';
import type { Segment } from './passages.js';

type TopicRule = {
  label: string;
  direct?: RegExp;
  cue: RegExp;
  context: RegExp;
};

export const literarySampleLimit = 96;

const rules: TopicRule[] = [
  {
    label: '소외와 외로움',
    direct: /외로움|외롭|외로웠|고독|소외|고립|쓸쓸|\blonel(?:y|iness)\b|\bisolation\b/iu,
    cue: /혼자|홀로|아무도|\balone\b|\bnobody\b/iu,
    context: /이해하지|이해해 주|말할 사람|친구도 없|상대해 주지|소속|\bno one (?:understand|listens?)|\bno friends\b/iu,
  },
  {
    label: '위선과 진정성',
    direct: /위선|가식|진정성|겉치레|허세|잘난\s*척|\bphon(?:y|ies|iness)\b|\bhypocrisy\b|\bauthenticity\b/iu,
    cue: /가짜|거짓말|거짓|솔직|척하는|척을|\bpretend\w*\b|\bfake\b/iu,
    context: /진심|가식|겉치레|허세|위선|정직|\bhonest\w*\b|\bsincer\w*\b/iu,
  },
  {
    label: '청소년기의 성장',
    direct: /청소년기|성장통|성장 소설|어른이 되는|철이 들|나이가 들어가|\bcoming of age\b|\bgrowing up\b/iu,
    cue: /청소년|어린 시절|학교|퇴학|학생|소년|꼬마|\badolescen\w*\b|\bteenager\w*\b/iu,
    context: /어른|나이가 들|세상에 나|자라|커서|성장|\badulthood\b|\bmatur\w*\b/iu,
  },
  {
    label: '어린 시절의 순수함',
    direct: /순수함|순수성을|천진난만|때묻지 않|\bloss of innocence\b|\bchildlike innocence\b/iu,
    cue: /순수|천진|순진|어린애|어린아이|아이들|\binnocen\w*\b|\bchildren\b/iu,
    context: /지켜|보호|간직|잃어|구해|떨어지|붙잡|상실|\bprotect\w*\b|\bpreserv\w*\b|\blost\b/iu,
  },
  {
    label: '상실과 애도',
    direct: /애도|사별|상실감|\bgrief\b|\bbereavement\b|\bmourn\w*\b/iu,
    cue: /죽은|죽었|죽음|장례|세상을 떠|돌아가셨|\bdied\b|\bdeath\b|\bfuneral\b/iu,
    context: /슬퍼|슬펐|슬픔|그리워|그립|보고 싶|기억나|울었|울고|\bgriev\w*\b|\bmiss (?:him|her|them)\b|\btears\b/iu,
  },
  {
    label: '정체성 탐색',
    direct: /정체성|나는 누구|내가 누구인지|내가 어떤 사람이|나답게|\bwho I am\b|\bpersonal identity\b/iu,
    cue: /내 모습|나 자신|\bmyself\b|\bsense of self\b/iu,
    context: /찾아|이해하|되려고|가치|다르게|\bdiscover\w*\b|\bunderstand\w*\b/iu,
  },
];

export const literaryTopicLabels = rules.map(rule=>rule.label);

const speaker = /나는|내가|나에게|나를|그녀는|그는|\b(?:I|he|she)\b/iu;
const dialogue = /[“”「」"‘’]|말했|대답했|물었|속삭|\b(?:said|asked|replied)\b/iu;

function nearby(text: string,cue: RegExp,context: RegExp) {
  for (const hit of text.matchAll(new RegExp(cue.source,cue.flags+'g'))) {
    const start = Math.max(hit.index-130,0);
    const end = hit.index+hit[0].length+130;
    const support = context.exec(text.slice(start,end));
    if (!support) continue;
    const offset = Math.min(hit.index,start+support.index);
    const stop = Math.max(hit.index+hit[0].length,start+support.index+support[0].length);
    return {offset,length:stop-offset};
  }
  return undefined;
}

const nonNarrative = /^(?:해설|작품 해설|옮긴이|번역 후기|책 소개|추천사|판권|서문|afterword|foreword|preface|copyright|introduction)(?:[\s_.:·-]|$)/iu;

export function literaryTopics(parts: Segment[]) {
  const narrative = parts.flatMap((part,index)=>{
    const text = keywordEvidenceText(part);
    if (!text || nonNarrative.test(part.chapterTitle?.trim() ?? '') || !speaker.test(text) || !dialogue.test(text))
      return [];
    return [{part,index,text}];
  });

  return rules.flatMap(rule=>{
    const matches = new Map<string,{index:number;offset:number;length:number;direct:boolean}>();
    for (const {part,index,text} of narrative) {
      const direct = rule.direct?.exec(text);
      const span = direct ? {offset:direct.index,length:direct[0].length} : nearby(text,rule.cue,rule.context);
      if (!span) continue;
      const key = part.unit+':'+part.start;
      if (!matches.has(key) || (direct && !matches.get(key)?.direct))
        matches.set(key,{index,...span,direct:Boolean(direct)});
    }
    const entries = [...matches.values()].sort((a,b)=>Number(b.direct)-Number(a.direct));
    // At least one explicit expression and evidence in a second narrative section.
    if (entries.length < 2 || !entries[0].direct) return [];
    return [{label:rule.label,score:entries.length+2*entries.filter(match=>match.direct).length,matches:entries.slice(0,2)}];
  }).sort((a,b)=>b.score-a.score).slice(0,4);
}
