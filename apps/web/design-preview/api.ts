import documents from './documents.json';
import type { Folder } from '../app/file-browser';

import {locations,originFor,parentFor,pathFor,folders,saved,save} from './locations';
const [root] = locations();
const date = '2026-12-06T00:00:00Z';
const user = {id:'preview-admin', email:'preview@example.test', role:'admin', status:'active', space_id:1, teams:[{id:1,name:'디자인 검토'}]};
const types = [
  {id:'guide',name:'가이드',description:'설계 및 운영 가이드',terms:['가이드'],active:true},
  {id:'report',name:'보고서',description:'검토 및 결과 보고서',terms:['검토'],active:true},
];
const entries: Folder['entries'] = documents.map(doc => ({
  id:doc.id, name:doc.title+'.md', folder:false, document_type:doc.type, keywords:doc.keywords,
  size:new TextEncoder().encode(doc.text).length, registered_at:date,
  location:pathFor(doc), parent_id:parentFor(doc), knowledge_state:'ready',
  thumbnail:{image:false,excerpt:doc.text,pending:false},
}));
const section = (text: string) => ({unit:'line' as const,start:3,end:3,text});
const indexing = {
  currentModel:'sample-embedding', enabled:true, totals:{ready:documents.length}, nextOffset:null, roots:[root],
  usage:[{provider:'preview',model:'sample-embedding',dimensions:768,purpose:'index',requests:'3',tokens:'280',unknown:'3',priced:'0',usd:'0',since:date}],
  entries:entries.map(entry => ({id:entry.id,name:entry.name,location:entry.location,status:'ready',reason:null,passages:1,indexed:1})),
};
const readResponses: Record<string, unknown> = {
  config:{clientId:null}, me:user, folder:{current:{id:root.id,name:root.name,parent_id:null},entries,roots:[root],uploadLimitMiB:64},
  'storage-roots':[root], 'admin/accounts':[user], 'upload-policy':{limitMiB:64},
  'admin/indexing':indexing, 'team/indexing':indexing, 'admin/storage':[], 'team/storage':[], 'mcp-tokens':[],
  'admin/embedding-key':{model:'sample-embedding',provider:'preview',dimensions:768,configured:true,editable:false},
  'admin/backup':{
    settings:{enabled:false,frequency:'daily',weekday:1,time:'02:00',retentionDays:30},
    status:{outcome:'success',lastSuccess:date,startedAt:date},
    archives:{files:[
      {name:'cibo-sample-2026-12-06.tar.enc',size:10485760,at:date},
      {name:'cibo-sample-2026-12-05.tar.enc',size:9437184,at:'2026-12-05T00:00:00Z'},
    ],lastDeletion:null,disk:{totalBytes:256*1024**3,usedBytes:94*1024**3,availableBytes:162*1024**3}},
  },
};

export function previewApi(path: string, init?: RequestInit) {
  init?.signal?.throwIfAborted();
  const url = new URL(path, 'https://preview.invalid/');
  const route = url.pathname.slice(1);
  const method = init?.method ?? 'GET';
  const roots = locations();
  const extra = saved<Folder['entries']>('uploads',[]);
  if(route==='admin/indexing/usage')return {usage:indexing.usage};
  if(route==='admin/models')return {
    embedding:saved('model-embedding',{enabled:true,configured:true,revision:0,model:'sample-embedding',dimensions:768,inputRate:null,outputRate:null,provider:'preview'}),
    inference:saved('model-inference',{enabled:false,configured:false,revision:0,model:'sample-chat',dimensions:0,inputRate:null,outputRate:null,provider:'preview'}),
    isbnEnrichment:saved('isbn-enrichment',true)
  };
  if(method==='POST'&&['admin/models/embedding','admin/models/inference'].includes(route)){
    const {model,dimensions,inputRate,outputRate,enabled,revision}=JSON.parse(String(init?.body));
    const value={model,dimensions,inputRate,outputRate,enabled,revision:revision+1,configured:true,provider:'preview'};
    save('model-'+route.split('/').pop(),value);
    return value;
  }
  if ((route==='admin/indexing'||route==='team/indexing')&&method==='GET'){
    const offset=Number(url.searchParams.get('offset')||0),limit=Number(url.searchParams.get('limit')||50);
    const statuses=url.searchParams.get('status')?.split(',');
    const filtered=indexing.entries.filter(item=>!statuses||statuses.includes(item.status));
    return {...indexing,entries:filtered.slice(offset,offset+limit),nextOffset:offset+limit<filtered.length?offset+limit:null,isbnEnrichment:saved('isbn-enrichment',true)};
  }
  if (route === 'admin/indexing/isbn-enrichment' && method === 'POST') {
    const {enabled} = JSON.parse(String(init?.body));
    save('isbn-enrichment',enabled);
    return {enabled};
  }
  if (route === 'document-types') return saved('document-types', types);
  if (method === 'POST' && /^admin\/document-types(?:\/[^/]+)?$/.test(route)) {
    const id = route.split('/')[2];
    const current = saved('document-types', types);
    const form = JSON.parse(String(init?.body)) as Omit<(typeof types)[number], 'id'>;
    if (!form.name.trim() || !form.description.trim() || form.terms.length > 30)
      throw new Error('유형명과 설명을 입력하고 분류 단어를 30개 이하로 줄이세요.');
    if (id && !current.some(type => type.id === id)) throw new Error('자료 유형을 찾을 수 없습니다.');
    const next = {...form, id: id ? decodeURIComponent(id) : crypto.randomUUID()};
    save('document-types', id ? current.map(type => type.id === id ? next : type) : [...current, next]);
    return next;
  }
  if (route==='storage-roots') return roots;
  if (route==='folder') {
    const place=[...roots,...folders].find(r=>r.id===(url.searchParams.get('id') || root.id));
    if (!place) throw new Error('저장소를 찾을 수 없습니다.');
    return {current:{id:place.id,name:place.name,parent_id:"parent_id" in place?place.parent_id:null},roots,uploadLimitMiB:64,
      entries:[...entries,...extra,...folders.map(f=>({...f,folder:true,size:null,registered_at:date}))].filter(item=>item.parent_id===place.id)};
  }
  if(route==='files' && method==='POST' && init?.body instanceof File) {
    const file=init.body, place=[...roots,...folders].find(r=>r.id===url.searchParams.get('parent'));
    if(!place) throw new Error('저장 위치를 선택하세요.');
    const item={id:crypto.randomUUID(),name:file.name,folder:false,size:file.size,parent_id:place.id,location:[place.name],registered_at:new Date().toISOString()};
    save('uploads',[...extra,item]); return item;
  }
  if (method === 'POST' && route === 'search/passages') {
    const {question, compare, keyword, documentType, previewRoots, folderId} = JSON.parse(String(init?.body));
    const terms = String(question).toLowerCase().match(/rag|검색|검수|회의|기준|재시험|모델|파인튜닝|색인|운영|문서/g) ?? [];
    const normalized = String(question).trim().toLowerCase();
    const hits = documents.filter(doc =>
      (!previewRoots || previewRoots.includes(originFor(doc)) || previewRoots.includes(parentFor(doc))) && (!folderId || folderId===originFor(doc)) &&
      (!documentType || documentType === doc.type) &&
      (!keyword || doc.keywords.some(item => item.toLowerCase().includes(String(keyword).toLowerCase()))) &&
      (terms.some(term => (doc.title + doc.text).toLowerCase().includes(term)) || (doc.title+doc.text).toLowerCase().includes(normalized)));
    const score = (doc: (typeof documents)[number]) => terms.reduce((total, term) => total +
      (doc.title.toLowerCase().includes(term) ? 5 : 0) +
      (doc.keywords.some(word => word.toLowerCase() === term) ? 3 : 0) +
      (doc.text.toLowerCase().includes(term) ? 1 : 0), 0);
    hits.sort((a,b)=>score(b)-score(a));
    if (compare) return {books:hits.map(doc => ({
      fileId:doc.id,title:doc.title,root:roots.find(r=>r.id===originFor(doc))?.name,
      evidence:[{text:doc.text,location:'3줄',previewUrl:'/?'+new URLSearchParams({read:'1',file:doc.id,segment:'0',offset:'0',revision:'1',length:String(Array.from(doc.text).length)})}],
    }))};
    return {results:hits.map(doc => ({
      ...section(doc.text),fileId:doc.id,name:doc.title+'.md',path:[...pathFor(doc),doc.title],root:roots.find(r=>r.id===originFor(doc))?.name,segment:0,revision:1,offset:0,
    }))};
  }
  if (method !== 'GET') throw Object.assign(new Error('검토용 사이트에서는 운영 설정을 변경할 수 없습니다.'),{status:403});
  if (Object.hasOwn(readResponses,route)) return readResponses[route];
  const rootScope=url.searchParams.get('folderId');
  const teamDocuments=documents.filter(doc=>roots.some(root=>root.id===originFor(doc)&&!root.personal)
    && (!rootScope || rootScope===originFor(doc) || rootScope===parentFor(doc)));
  if (route === 'search') {
    const query = (url.searchParams.get('q') ?? '').toLowerCase();
    const keyword = (url.searchParams.get('keyword') ?? '').toLowerCase();
    const folderId=url.searchParams.get('folderId');
    const candidates=url.searchParams.has('topics') ? entries.filter(entry=>teamDocuments.some(doc=>doc.id===entry.id)) : [...entries,...extra];
    return candidates.filter(entry =>
      (!folderId || entry.parent_id===folderId || entry.parent_id?.startsWith(folderId+'/')) &&
      entry.name.toLowerCase().includes(query) && (!keyword || entry.keywords?.some(item => item.toLowerCase().includes(keyword))));
  }
  if (route === 'keywords') {
    const counts=new Map<string,number>();
    for(const doc of teamDocuments) for(const keyword of new Set(doc.keywords)) counts.set(keyword,(counts.get(keyword)??0)+1);
    return [...counts].map(([keyword,count])=>({key:keyword,label:keyword,count}));
  }
  if (route === 'trash') return [];
  const [,id,operation] = route.split('/');
  const index = documents.findIndex(doc => doc.id === id);
  if (route.startsWith('files/') && index !== -1) {
    if (operation === 'text') return {name:entries[index].name,status:'ready',reason:null,segments:[section(documents[index].text)],total:1,offset:0,nextOffset:null,revision:1};
    if (operation === 'info') return {...entries[index],revision:1};
    if (operation === 'versions') return [];
  }
  throw Object.assign(new Error('이 항목의 샘플 데이터는 준비되어 있지 않습니다.'),{status:404});
}
