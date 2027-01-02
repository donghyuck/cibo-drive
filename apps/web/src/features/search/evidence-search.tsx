import {Dropdown} from '../../shared/ui/ui-controls';
import { UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from '../../shared/i18n/drive-language';
import { LoadingImage } from '../../shared/ui/loading-image';
import knowledgeWelcome from '../../../app/search-cibo.webp';
import type { StorageRoot } from '../settings/storage-settings';
import { EvidenceTranslation } from './evidence-translation';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { WorkspaceHero } from '../workspace/workspace-hero';
import { CatalogTypes } from '../workspace/catalog-fields';
import { EvidenceTypeMenu } from './evidence-type-menu';
import { useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, ArrowUp, ChevronDown, LoaderCircle, Square } from 'lucide-react';
import { api } from '../../shared/api/drive-api';
import { sourceLocation, type Section } from '../reader/document-sources';

export type EvidenceHit = Section & {
  fileId: string;
  name: string;
  path: string[];
  root?: string;
  segment: number;
  revision?: number;
  offset: number;
};

type ComparisonDocument = {
  fileId: string;
  title: string;
  root: string;
  meetingDate?: string | null;
  evidence: { text:string; location:string; previewUrl:string }[];
};
type SourceBatch = {
  name: string;
  state: 'pending' | 'done' | 'failed' | 'cancelled';
  groups?: EvidenceHit[][];
  books?: ComparisonDocument[];
  retry?: () => void;
};
type SearchTurn = { question: string } & (
  | { state: 'pending' }
  | { state: 'done'; groups: EvidenceHit[][] }
  | { state: 'compared'; books: ComparisonDocument[] }
  | { state: 'failed'; message: string }
  | { state: 'cancelled' }
  | { state: 'federated'; batches: SourceBatch[] }
);

import { designPreview } from '../../shared/preferences';
import { locations, folders } from '@cibo/demo';
import { AgentSelection } from '@cibo/demo';
export function EvidenceSearch({
  previewScope,
  active,
  roots,
  open,
  initialDocumentType = '',
  initialProject = '',
}: {
  previewScope?:string;
  active: boolean;
  roots: StorageRoot[];
  initialDocumentType?:string;
  initialProject?:string;
  open: (hit: EvidenceHit) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const {label} = useDriveLocale();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (active && matchMedia('(pointer: fine)').matches) field.current?.focus({preventScroll:true});
  }, [active]);
  const newest = useRef<HTMLDetailsElement>(null);
  const request = useRef<AbortController | null>(null);
  const [rootId, setRootId] = useState('');
  const [scopeIds,setScopeIds]=useState<string[]>(()=>previewScope?[previewScope]:locations().filter(r=>!r.personal).map(r=>r.id));
  const scopeFolder=folders.find(f=>f.id===previewScope);
  const activeScope=[...roots,...(scopeFolder?[scopeFolder]:[])].filter(r=>scopeIds.includes(r.id));
  const selectedLocations=locations().filter(location=>activeScope.some(root=>root.id===location.id));
  const scopeLabel=[
    ...(selectedLocations.some(location=>!location.personal) || activeScope.some(root=>root.id===scopeFolder?.id) ? ['팀 저장소'] : []),
    ...(selectedLocations.some(location=>location.personal) ? ['OneDrive'] : []),
  ].join(' + ') || '선택 없음';
  const [demo,setDemo]=useState<'normal'|'slow'|'fail'>('normal');
  const [advanced,setAdvanced]=useState(false);
  const [compare, setCompare] = useState(false);
  const [question, setQuestion] = useState('');
  const [keyword,setKeyword] = useState("");
  const [selectedType,setDocumentType] = useState(initialDocumentType);
  const definitions = useContext(CatalogTypes);
  const documentType = definitions.some(type=>type.id===selectedType && type.active) ? selectedType : '';
  const [project,setProject] = useState(initialProject);
  const [keywordsOpen,setKeywordsOpen] = useState(false);
  const filtersId = useId();
  const keywordFilterCount = [keyword.trim(),project.trim()].filter(Boolean).length;
  const [turns, setTurns] = useState<SearchTurn[]>([]);
  const busy = turns.some(turn=>turn.state==='pending' || (turn.state==='federated' && turn.batches.some(batch=>batch.state==='pending')));
  const started = turns.length>0;
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!turns.length) return;
    const frame=requestAnimationFrame(()=>newest.current?.scrollIntoView({block:'start'}));
    return ()=>cancelAnimationFrame(frame);
  }, [turns.length]);

  async function search(event: FormEvent, example?:string) {
    event.preventDefault();
    const submitted = (example ?? question).trim();
    if (!submitted || request.current || (designPreview && !activeScope.length)) return;
    const controller = new AbortController();
    request.current = controller;
    setQuestion('');
    setKeywordsOpen(false);
    const payload = {question:submitted, keyword:keyword.trim() || undefined, documentType:documentType || undefined, project:project.trim() || undefined, folderId:rootId || undefined, compare:compare || (designPreview && /비교|compare/i.test(submitted))};
    const query=(signal:AbortSignal, previewRoots?:string[])=>api('search/passages',{
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({...payload,previewRoots}), signal,
    });
    if (designPreview) {
      const position=turns.length;
      const personal=activeScope.filter(root=>selectedLocations.some(location=>location.id===root.id && location.personal));
      const team=activeScope.filter(root=>!personal.some(location=>location.id===root.id));
      const targets=[{name:'팀 문서',rows:team},{name:'OneDrive',rows:personal}].filter(target=>target.rows.length);
      setTurns(previous=>[...previous,{question:submitted,state:'federated',batches:targets.map(target=>({name:target.name,state:'pending'}))}]);
      function update(index:number,batch:SourceBatch) {
        setTurns(previous=>previous.map((turn,i)=>i===position && turn.state==='federated'
          ? {...turn,batches:turn.batches.map((item,j)=>j===index ? batch : item)} : turn));
      }
      async function run(target:(typeof targets)[number], index:number, controller:AbortController, simulation:typeof demo) {
        const {signal}=controller;
        try {
          if(target.name==='OneDrive' && simulation!=='normal') {
            await new Promise<void>(resolve=>setTimeout(resolve,simulation==='slow'?3000:1000));
            signal.throwIfAborted();
            if(simulation==='fail') throw new Error('OneDrive 데모 응답 실패');
          }
          const data=await query(signal,target.rows.map(root=>root.id));
          if(signal.aborted) return;
          update(index,{name:target.name,state:'done',books:data.books,groups:data.results?.map((result:EvidenceHit)=>[result])});
        } catch {
          if(signal.aborted)return;
          update(index,{name:target.name,state:'failed',retry:()=>{
            if(request.current)return;
            const retryController=new AbortController();
            request.current=retryController;
            update(index,{name:target.name,state:'pending'});
            void run(target,index,retryController,'normal').finally(()=>{
              if(request.current===retryController)request.current=null;
            });
          }});
        }
      }
      try {
        await Promise.all(targets.map((target,index)=>run(target,index,controller,demo)));
      } finally {
        if(request.current===controller)request.current=null;
      }
      return;
    }
    setTurns(previous => [...previous, { question: submitted, state: 'pending' }]);
    function finish(turn: SearchTurn) {
      setTurns(previous => [...previous.slice(0, -1), turn]);
    }
    try {
      const data = await query(controller.signal);
      if (!controller.signal.aborted) {
        if (compare) {
          finish({ question: submitted, state: 'compared', books: data.books });
          return;
        }
        const result: { results: EvidenceHit[]; groups?: number[][] } = data;
        const indexes = result.groups ?? result.results.map((_, i) => [i]);
        const groups = indexes.map(group => group.map(i => result.results[i])).filter(group => group.length);
        finish({ question: submitted, state: 'done', groups });
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        const error = e as Error & { status?: number };
        const failure: SearchTurn = { question: submitted, state: 'failed', message: error.message };
        if (error.status === 401 || error.status === 403) setTurns([failure]);
        else finish(failure);
        setQuestion(draft => draft || submitted);
      }
    } finally {
      if (request.current===controller) request.current = null;
    }
  }

  function cancel() {
    const controller=request.current;
    if (!controller) return;
    request.current=null;
    controller.abort();
    setTurns(previous=>previous.map(turn=>turn.state==='pending' ? {...turn,state:'cancelled'} :
      turn.state==='federated' ? {...turn,batches:turn.batches.map(batch=>batch.state==='pending' ? {...batch,state:'cancelled'} : batch)} : turn));
    const last=turns.at(-1);
    if(last?.state==='pending') setQuestion(draft=>draft || last.question);
    field.current?.focus({preventScroll:true});
  }
  return (
    <section className="evidence-workspace" aria-label={label('지식 검색','Knowledge Search')} data-started={started}>
      <WorkspaceHero scene="netConnect" className="evidence-workspace-bar">
        {started && <>
          <h2>{label('지식 검색','Knowledge Search')}</h2>
          <small>{label('문서 근거 검색','Document evidence search')}</small>
        </>}
      </WorkspaceHero>
      <div className="evidence-history" hidden={!started}>
        {turns.map((turn, index) => (
          <details key={index} open={index === turns.length - 1}
            ref={index === turns.length - 1 ? newest : undefined} className="evidence-turn">
            <summary><h3>{turn.question}</h3></summary>
            {turn.state === 'pending' && <ContentSkeleton layout="evidence" label={label('관련 문단을 찾고 있습니다…','Finding relevant passages…')} />}
            {turn.state === 'failed' && <p role="alert">{turn.message}</p>}
            {turn.state === 'cancelled' && <p role="status">{label('검색을 중단했습니다.','Search stopped.')}</p>}
            {turn.state==='federated' && <FederatedSources question={turn.question} batches={turn.batches} open={open} busy={busy}/>}
            {turn.state === 'compared' && <ComparisonSources books={turn.books} />}
            {turn.state === 'done' && (
              turn.groups.length > 0
                ? <EvidenceSources groups={turn.groups} open={open} />
                : <p role="status">{label('검색할 수 있는 문단이 없습니다.','No matching passages.')}</p>
            )}
            {designPreview && (turn.state==='done'||turn.state==='compared') && <AgentSelection question={turn.question} ids={turn.state==='done'?turn.groups.flat().map(h=>h.fileId):turn.books.map(b=>b.fileId)}/>}
          </details>
        ))}
      </div>
      <form className="evidence-composer" onSubmit={search}>
        {!started && <div className="evidence-welcome">
          <LoadingImage className="search-character" src={knowledgeWelcome.src} width={knowledgeWelcome.width} height={knowledgeWelcome.height} alt="" />
          <h2>{label('문서에 무엇을 물어볼까요?','Ask a question about your documents')}</h2>
        </div>}
        <label className="question-label" htmlFor="drive-question">{label('내 문서에 질문하기','Ask about my documents')}</label>
        <div className="evidence-input">
          <textarea
            id="drive-question"
            ref={field}
            onKeyDown={event=>{
              if(event.key==='Enter' && !event.shiftKey && !event.nativeEvent.isComposing){
                event.preventDefault();
                if(!busy && question.trim()) event.currentTarget.form?.requestSubmit();
              }
            }}
            rows={2}
            maxLength={2000}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={label('문서에서 무엇을 찾고 싶으세요?','What would you like to find in your documents?')}
          />
          <div className="composer-controls">
            <div className="evidence-filter-triggers">
               {designPreview && <details className="ux-scope"><summary><LocalizedUiText id="ui.search-scope"/> {scopeLabel} <ChevronDown size={13}/></summary><div>{scopeFolder && <label><input type="checkbox" checked={scopeIds.includes(scopeFolder.id)} onChange={e=>setScopeIds(e.target.checked?[...scopeIds,scopeFolder.id]:scopeIds.filter(id=>id!==scopeFolder.id))}/>{scopeFolder.name} <LocalizedUiText id="ui.folder"/></label>}{[false,true].map(personal=><section key={String(personal)}><strong>{personal?localizedUi("ui.personal-storage"):localizedUi("ui.team-storage")}</strong>{locations().filter(r=>r.personal===personal).map(r=><label key={r.id}><input type="checkbox" checked={scopeIds.includes(r.id)} onChange={e=>setScopeIds(e.target.checked?[...scopeIds,r.id]:scopeIds.filter(id=>id!==r.id))}/>{r.name}</label>)}</section>)}<button type="button" onClick={e=>e.currentTarget.closest('details')?.removeAttribute('open')}><LocalizedUiText id="ui.done"/></button></div></details>}
              {!designPreview && roots.length > 1 && <Dropdown aria-label={label('검색 저장소','Search storage')} value={rootId}
                onChange={e => setRootId(e.target.value)}>
                <option value="">{label('모든 저장소','All storage roots')}</option>
                {roots.map(root => <option key={root.id} value={root.id}>{root.name}</option>)}
              </Dropdown>}
              {designPreview && <button type="button" className="evidence-filter-toggle" aria-expanded={advanced} onClick={()=>{setAdvanced(!advanced);setKeywordsOpen(false);}}><LocalizedUiText id="ui.search-options"/></button>}
              {designPreview && advanced && selectedLocations.some(location=>location.personal) && <label className="evidence-demo-mode"><LocalizedUiText id="ui.onedrive-response-demo"/><Dropdown value={demo} onChange={event=>setDemo(event.target.value as typeof demo)}>
                  <option value="normal"><LocalizedUiText id="ui.normal"/></option><option value="slow"><LocalizedUiText id="ui.delayed"/></option><option value="fail"><LocalizedUiText id="ui.failed"/></option>
                </Dropdown>
              </label>}
              {(!designPreview || advanced) && <>              <button type="button" className="evidence-filter-toggle" aria-pressed={compare}
                onClick={() => setCompare(value => !value)}>{label('문서 비교','Compare documents')}</button>
              <EvidenceTypeMenu definitions={definitions} selected={documentType} onSelect={setDocumentType}
                onOpen={()=>setKeywordsOpen(false)}/>
              <button type="button" className="evidence-filter-toggle" aria-expanded={keywordsOpen}
                aria-controls={filtersId+'-keywords'} onClick={()=>setKeywordsOpen(open=>!open)}>
                {label('키워드','Keywords')}
                {keywordFilterCount>0 && <span className="drive-filter-count">{keywordFilterCount}</span>}
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              </>}
            </div>
            <div className="evidence-submit-group">
              {busy ? <>
                <span className="evidence-progress" role="status">
                  <LoaderCircle size={16} aria-hidden="true" />
                  {label('검색 중','Searching')}
                </span>
                <button className="primary" type="button" onClick={cancel}
                  aria-label={label('검색 중단','Stop search')} title={label('검색 중단','Stop search')}>
                  <Square size={14} fill="currentColor" aria-hidden="true" />
                </button>
              </> : <button className="primary" type="submit" aria-label={label('검색','Search')}
                title={label('검색','Search')} disabled={!question.trim() || (designPreview && !activeScope.length)}>
                <ArrowUp size={19} aria-hidden="true" />
              </button>}
            </div>
          </div>
          <div className="catalog-filters evidence-filters" id={filtersId+'-keywords'} hidden={!keywordsOpen}>
            <input className="plain-search-input" aria-label={label('검색 핵심 키워드','Search keywords')} placeholder={label('핵심 키워드','Keywords')} value={keyword} maxLength={48} onChange={e=>setKeyword(e.target.value)}/>
            <input className="plain-search-input" aria-label={label('검색 프로젝트','Search project')} placeholder={label('프로젝트 이름','Project name')} value={project} maxLength={80} onChange={e=>setProject(e.target.value)}/>
          </div>
        </div>
        {designPreview && !started && <button type="button" className="ux-example" onClick={e=>void search(e,'검수 기준을 비교해줘')}><LocalizedUiText id="ui.example-question-compare-the-acceptance-criteria"/></button>}
      </form>
    </section>
  );
}

function FederatedSources({question,batches,open,busy}: {question:string;batches:SourceBatch[];open:(hit:EvidenceHit)=>void;busy:boolean}) {
  const {t:localizedUi}=useUiLocale();

  const oneDrive=batches.find(batch=>batch.name==='OneDrive');
  const team=batches.find(batch=>batch.name==='팀 문서');
  const compared=batches.flatMap(batch=>batch.books ?? []);
  const byRoot=Array.from(new Set(compared.map(book=>book.root))).map(root=>compared.find(book=>book.root===root)!);
  const firstPerSource=batches.flatMap(batch=>batch.books?.slice(0,1) ?? []);
  const leaders=firstPerSource.length>1 ? firstPerSource : byRoot.length>1 ? byRoot.slice(0,2) : [];
  return <>
    {oneDrive?.state==='pending' && team?.state==='done' && <p role="status" className="evidence-source-progress"><LocalizedUiText id="ui.team-results-shown-checking-onedrive"/></p>}
    {leaders.length>0 && <section aria-label={localizedUi("ui.key-evidence-by-storage")}><h4><LocalizedUiText id="ui.key-evidence-by-storage"/></h4><ComparisonSources books={leaders} paired /></section>}
    <div className="evidence-federated" data-multiple={batches.length>1}>
      {batches.map(batch=><section key={batch.name}>
        <h4>{batch.name}</h4>
        {batch.state==='pending' ? <div className="evidence-pending-card"><ContentSkeleton layout="evidence" count={1} label={batch.name+localizedUi("ui.checking")}/></div> :
          batch.state==='failed' ? <div className="evidence-source-error">
            <span role="status">{batch.name} <LocalizedUiText id="ui.response-failed"/></span>
            <button type="button" disabled={busy} onClick={batch.retry}><LocalizedUiText id="ui.try-again"/></button>
          </div> : batch.state==='cancelled' ? <p role="status"><LocalizedUiText id="ui.stop-search"/></p> :
          batch.books ? <ComparisonSources books={batch.books.filter(book=>!leaders.some(item=>item.fileId===book.fileId))} hideEmpty={leaders.length>0} /> :
          batch.groups?.length ? <EvidenceSources groups={batch.groups} open={open}/> : <p><LocalizedUiText id="ui.no-matching-evidence"/></p>}
      </section>)}
    </div>
    <AgentSelection question={question} ids={batches.flatMap(batch=>batch.books?.map(book=>book.fileId) ?? batch.groups?.flat().map(hit=>hit.fileId) ?? [])}/>
  </>;
}

function ComparisonSources({books,paired=false,hideEmpty=false}: {books: ComparisonDocument[];paired?:boolean;hideEmpty?:boolean}) {
  const {label} = useDriveLocale();
  if (!books.length) return hideEmpty ? null : <p role="status">{label('비교할 문서를 찾지 못했습니다.','No documents found to compare.')}</p>;
  return <div className={paired ? "evidence-sources evidence-paired" : "evidence-sources"} aria-label={label('문서별 비교 근거','Evidence by document')}>
    {!hideEmpty && books.filter(book=>book.evidence.length).length < 2 && <p role="status">
      {label('두 문서를 비교할 근거가 부족합니다.','There is insufficient evidence to compare two documents.')}</p>}
    <ul>{books.map(book => <li key={book.fileId} className="evidence-source-group">
      <strong>{book.title}</strong>
      <small>{book.root}{book.meetingDate !== undefined && ' · '+(book.meetingDate ?? label('회의일 미확인','Meeting date unverified'))}</small>
      {book.evidence.map(hit => <div key={hit.previewUrl} className="evidence-hit">
        <a href={hit.previewUrl} target="_blank" rel="noopener">{book.title} · {hit.location} <ArrowUpRight size={14} aria-hidden="true" /></a>
        <span className="evidence-excerpt">{hit.text}</span>
      </div>)}
    </li>)}</ul>
  </div>;
}

function EvidenceSources({ groups, open }: {
  groups: EvidenceHit[][];
  open: (hit: EvidenceHit) => void;
}) {
  const {language,label} = useDriveLocale();
  const documents = new Set(groups.flatMap(group=>group.map(hit=>hit.fileId))).size;
  const passages = groups.reduce((sum,group)=>sum+group.length,0);
  return (
    <div className="evidence-sources">
      <div className="evidence-source-summary">
        <h4>{label('근거와 출처','Evidence and sources')}</h4>
        <span>{label(`문서 ${documents}개 · 근거 ${passages}개`,`Documents: ${documents} · Passages: ${passages}`)}</span>
      </div>
      <ul>
        {groups.map(group => (
          <li className="evidence-source-group"
            key={[group[0].fileId, group[0].segment, group[0].offset].join(':')}>
            <strong>{group[0].name}</strong>
            {group[0].path.length > 1 && <small>{[
              group[0].root ?? group[0].path[0], ...group[0].path.slice(1, -1),
            ].join(' / ')}</small>}
            {group.map(hit => (
              <div key={[hit.fileId, hit.segment, hit.offset].join(':')}>
                <button type="button"
                  className="evidence-hit"
                  onClick={() => open(hit)}
                  aria-label={hit.name + ' · ' + sourceLocation(hit,language) + ' · ' + hit.text.slice(0, 60)}>
                  <span className="evidence-title-row">
                    {sourceLocation(hit,language)}
                    <ArrowUpRight size={16} aria-hidden="true" />
                  </span>
                  <span className="evidence-excerpt">{hit.text}</span>
                </button>
                <EvidenceTranslation key={language} text={hit.text} />
              </div>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}
