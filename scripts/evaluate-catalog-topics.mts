import { strict as assert } from 'node:assert';
import { catalogTopicModel } from '../apps/api/src/catalog-topic-model.js';
import { deriveCatalog } from '../apps/api/src/document-catalog.js';
import type { Segment } from '../apps/api/src/passages.js';

const examples = [
  {
    name:'빈 의자가 있는 저녁.epub', expected:['소외와 외로움'],
    unit:'chapter',
    passages:[
      '나는 빈 집에 돌아올 때마다 아무에게도 하루 이야기를 해 줄 수 없었다. 엄마가 건 전화도 받지 않았다.',
      '“같이 걸을까?” 그가 물었다. 하지만 나는 혼자서 불 켜진 가게만 오래 바라봤다. 내 옆에는 이야기할 이가 없었다.',
      '나는 빈 의자를 식탁으로 당겼다. 누구도 찾아오지 않는 저녁이 반복되자 방이 점점 낯설었다.',
    ],
  },
  {
    name:'갈림길에서.epub', expected:['청소년기의 성장'],
    unit:'chapter',
    passages:[
      '“네가 스스로 정할 일이야.” 그는 말했다. 나는 교복을 벗어 개고, 내일도 누군가가 결정을 대신 내려주길 바라던 마음을 돌아봤다.',
      '학교를 졸업하고 첫 선택을 했다. 나는 선택에 실망할 수 있다는 사실까지 받아들이며 어른이 되는 일이 무엇인지 조금 알게 됐다.',
    ],
  },
  {
    name:'운영 승인 문서.md', expected:['백업·복구'],
    unit:'paragraph',
    passages:[
      '서비스 장애 복구를 위해 운영 데이터를 암호화해 백업하고 보관 장소의 접근을 기록합니다.',
      '복원 훈련에 앞서 재해 복구 절차를 점검합니다. 원본의 체크섬과 복원된 바이트가 같은지 비교합니다.',
    ],
  },
  {
    name:'대화 상태 기록.txt', expected:[],
    unit:'line',
    passages:[
      '화면을 다시 열면 직전 대화의 history 화면을 복원합니다. 예시 스크립트는 Python으로 두 줄을 보여 줍니다.',
      '다음 입력은 앞선 메시지의 순서를 표시합니다. 테스트 데이터의 변경 이력은 별도 목록으로 출력합니다.',
    ],
  },
] as const;

function report(rows:{name:string;expected:string[];labels:string[]}[]) {
  const sum=(values:number[])=>values.reduce((total,value)=>total+value,0);
  const judgments=rows.map(row=>{
    const labels=row.labels.slice(0,3);
    const matched=labels.filter(label=>row.expected.includes(label)).length;
    return {...row,labels,matched};
  });
  const matched=sum(judgments.map(row=>row.matched));
  const returned=sum(judgments.map(row=>row.labels.length));
  const expected=sum(judgments.map(row=>row.expected.length));
  return {precisionAt3:returned ? matched/returned : null,recallAt3:expected ? matched/expected : null,
    wrongAssignments:returned-matched,documentsWithLabels:judgments.filter(row=>row.labels.length).length,documents:judgments};
}

const prepared=examples.map(example=>({
  ...example,
  rows:example.passages.map((text,segment)=>({
    segment,part:{unit:example.unit,start:segment+1,end:segment+1,text} satisfies Segment,
  })),
}));
const cases=prepared.map(({name,rows,expected})=>({
  name,rows,expected:[...expected],labels:deriveCatalog(name,rows,[]).browseTopics,
}));
const baseline=report(cases.map(({name,expected,labels})=>({name,expected,labels})));
const useProvider=process.argv.includes('--model');
const provider=useProvider ? catalogTopicModel(process.env) : undefined;
if (useProvider) assert.ok(provider,'Set CIBO_TOPIC_URL and CIBO_TOPIC_MODEL before evaluating an external provider.');
if (!provider) {
  console.log(JSON.stringify({synthetic:true,baseline},null,2));
} else {
  const results=[];
  for (const {name,expected,rows,labels} of cases) {
    const started = performance.now();
    const verified=await provider(rows,name.endsWith('.epub'));
    results.push({name,expected,labels:verified.topics.length ? verified.topics.map(topic=>topic.label) : labels,
      outcome:verified.outcome,elapsedMs:Math.round(performance.now()-started),
      evidenceCount:verified.topics.reduce((count,topic)=>count+topic.evidence.length,0),usage:verified.usage});
  }
  console.log(JSON.stringify({synthetic:true,baseline,experimental:report(results)},null,2));
}
