import { useDriveLocale } from './drive-language';
import { EvidenceTranslation } from './evidence-translation';
import { ContentSkeleton } from './content-skeleton';
import { WorkspaceHero } from './workspace-hero';
import { CatalogOptions, CatalogTypes } from './catalog-fields';
import { useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, ArrowUp, ChevronDown, LoaderCircle, Square } from 'lucide-react';
import { api } from './drive-api';
import { sourceLocation, type Section } from './document-sources';

export type EvidenceHit = Section & {
  fileId: string;
  name: string;
  path: string[];
  segment: number;
  revision?: number;
  offset: number;
};

type SearchTurn = { question: string } & (
  | { state: 'pending' }
  | { state: 'done'; groups: EvidenceHit[][] }
  | { state: 'failed'; message: string }
  | { state: 'cancelled' }
);

export function EvidenceSearch({
  active,
  open,
  initialDocumentType = '',
  initialProject = '',
}: {
  active: boolean;
  initialDocumentType?:string;
  initialProject?:string;
  open: (hit: EvidenceHit) => void;
}) {
  const {label} = useDriveLocale();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (active && matchMedia('(pointer: fine)').matches) field.current?.focus({preventScroll:true});
  }, [active]);
  const newest = useRef<HTMLElement>(null);
  const request = useRef<AbortController | null>(null);
  const [question, setQuestion] = useState('');
  const [keyword,setKeyword] = useState("");
  const [selectedType,setDocumentType] = useState(initialDocumentType);
  const definitions = useContext(CatalogTypes);
  const documentType = definitions.some(type=>type.id===selectedType && type.active) ? selectedType : '';
  const [project,setProject] = useState(initialProject);
  const [openFilter,setOpenFilter] = useState<'type'|'keywords'|null>(null);
  const filtersId = useId();
  const keywordFilterCount = [keyword.trim(),project.trim()].filter(Boolean).length;
  const [turns, setTurns] = useState<SearchTurn[]>([]);
  const busy = turns.at(-1)?.state === 'pending';
  const started = turns.length>0;
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    newest.current?.scrollIntoView({ block: 'start' });
  }, [turns.length]);

  async function search(event: FormEvent) {
    event.preventDefault();
    const submitted = question.trim();
    if (!submitted || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setTurns(previous => [...previous, { question: submitted, state: 'pending' }]);
    setQuestion('');
    setOpenFilter(null);
    function finish(turn: SearchTurn) {
      setTurns(previous => [...previous.slice(0, -1), turn]);
    }
    try {
      const data: { results: EvidenceHit[]; groups?: number[][] } = await api('search/passages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: submitted, keyword: keyword.trim() || undefined, documentType: documentType || undefined, project: project.trim() || undefined }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        const indexes = data.groups ?? data.results.map((_, i) => [i]);
        const groups = indexes.map(group => group.map(i => data.results[i])).filter(group => group.length);
        finish({ question: submitted, state: 'done', groups });
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        finish({ question: submitted, state: 'failed', message: (e as Error).message });
        setQuestion(draft => draft || submitted);
      }
    } finally {
      if (request.current===controller) request.current = null;
    }
  }

  function cancel() {
    const controller=request.current;
    const last=turns.at(-1);
    if (!controller || last?.state!=='pending') return;
    request.current=null;
    controller.abort();
    setTurns(previous=>[...previous.slice(0,-1),{question:last.question,state:'cancelled'}]);
    setQuestion(draft=>draft || last.question);
    field.current?.focus({preventScroll:true});
  }
  return (
    <section className="evidence-workspace" aria-label={label('지식 검색','Knowledge Search')} data-started={started}>
      <WorkspaceHero scene="knowledge" className="evidence-workspace-bar">
        {started && <>
          <h2>{label('지식 검색','Knowledge Search')}</h2>
          <small>{label('검색 범위 · 팀 문서 공간','Search scope · Team workspace')}</small>
        </>}
      </WorkspaceHero>
      <div className="evidence-history" hidden={!started}>
        {turns.map((turn, index) => (
          <article key={index} ref={index === turns.length - 1 ? newest : undefined}
            className="evidence-turn" aria-labelledby={'evidence-question-' + index}>
            <h3 id={'evidence-question-' + index}>{turn.question}</h3>
            {turn.state === 'pending' && <ContentSkeleton layout="article" label={label('관련 문단을 찾고 있습니다…','Finding relevant passages…')} />}
            {turn.state === 'failed' && <p role="alert">{turn.message}</p>}
            {turn.state === 'cancelled' && <p role="status">{label('검색을 중단했습니다.','Search stopped.')}</p>}
            {turn.state === 'done' && (
              turn.groups.length > 0
                ? <EvidenceSources groups={turn.groups} open={open} />
                : <p role="status">{label('검색할 수 있는 문단이 없습니다.','No matching passages.')}</p>
            )}
          </article>
        ))}
      </div>
      <form className="evidence-composer" onSubmit={search}>
        {!started && <div className="evidence-welcome">
          <img src="/icon.png" width={35} height={35} alt="" />
          <h2>{label('무엇을 알고 싶으세요?','What would you like to know?')}</h2>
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
              <button type="button" className="evidence-filter-toggle" aria-expanded={openFilter==='type'}
                aria-controls={filtersId+'-type'} onClick={()=>setOpenFilter(open=>open==='type' ? null : 'type')}>
                {label('자료 유형','Document type')}
                {documentType && <span className="drive-filter-count">1</span>}
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              <button type="button" className="evidence-filter-toggle" aria-expanded={openFilter==='keywords'}
                aria-controls={filtersId+'-keywords'} onClick={()=>setOpenFilter(open=>open==='keywords' ? null : 'keywords')}>
                {label('키워드','Keywords')}
                {keywordFilterCount>0 && <span className="drive-filter-count">{keywordFilterCount}</span>}
                <ChevronDown size={13} aria-hidden="true" />
              </button>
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
                title={label('검색','Search')} disabled={!question.trim()}>
                <ArrowUp size={19} aria-hidden="true" />
              </button>}
            </div>
          </div>
          <div className="catalog-filters evidence-filters" id={filtersId+'-type'} hidden={openFilter!=='type'}>
            <select className="form-select" aria-label={label('검색 자료 유형','Search document type')} value={documentType} onChange={e=>setDocumentType(e.target.value)}>
              <option value="">{label('모든 자료 유형','All document types')}</option><CatalogOptions activeOnly/>
            </select>
          </div>
          <div className="catalog-filters evidence-filters" id={filtersId+'-keywords'} hidden={openFilter!=='keywords'}>
            <input aria-label={label('검색 핵심 키워드','Search keywords')} placeholder={label('핵심 키워드','Keywords')} value={keyword} maxLength={48} onChange={e=>setKeyword(e.target.value)}/>
            <input aria-label={label('검색 프로젝트','Search project')} placeholder={label('프로젝트 이름','Project name')} value={project} maxLength={80} onChange={e=>setProject(e.target.value)}/>
          </div>
        </div>
      </form>
    </section>
  );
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
            {group[0].path.length > 1 && <small>{group[0].path.slice(0, -1).join(' / ')}</small>}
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
