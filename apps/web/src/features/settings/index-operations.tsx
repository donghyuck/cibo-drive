import {Dropdown} from './ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from './drive-language';
import { ContentSkeleton } from './content-skeleton';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './drive-api';

export const indexLabels = {
  extraction_failed: '본문 추출 실패',
  empty: '추출할 본문 없음',
  missing: '미지원 형식',
  unindexed:'색인 대기열 미등록',
  encrypted:'암호화 · 원본 보호',
  ocr:'OCR 필요',
  hwp:'HWP 추출기 필요',
  archive:'압축파일 · 내부 추출 필요',
  extracting: '본문 추출 대기 또는 처리 중',
  splitting: '검색 문단 생성 대기',
  failed: '임베딩 실패',
  disabled: '임베딩 모델 미설정',
  ready: '색인 완료',
  model_changed: '모델 변경으로 재색인 대기',
  pending: '임베딩 대기 또는 처리 중',
};
type Entry = {
  revision:number;
  id: string;
  name: string;
  location: string[];
  status: keyof typeof indexLabels;
  reason: string | null;
  passages: number | null;
  indexed: number;
};
type UsageRow = {
  provider: string;
  model: string;
  dimensions: number;
  purpose: keyof typeof purposes;
  requests: string;
  tokens: string;
  unknown: string;
  priced: string;
  usd: string;
  since: string;
};
function usd(n: number) {
  return n.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 10,
  });
}
type Metric = { label: string; value: number | null; tone?: 'failed' | 'pending' };
function MetricBars({
  title,
  unit,
  values, format,
}: {
  title: string;
  unit?: string;
  format?: (value:number) => string;
  values: Metric[];
}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  const maximum = Math.max(...values.map((item) => item.value ?? 0), Number.EPSILON);
  return (
    <section className="metric-panel" data-summary={false} aria-label={title}>
      <h3>{title}</h3>
      <dl>
        {values.map((item) => (
          <div key={localize(item.label)} data-tone={item.tone}>
            <dt>
              <span>{localize(item.label)}</span>
              <strong>
                {item.value === null ? localizedUi("ui.not-estimated") : format ? format(item.value) : item.value.toLocaleString()+(unit??'')}
              </strong>
            </dt>
            <dd
              className="metric-track"
              data-tone={item.tone}
              aria-hidden="true"
            >
              <span style={{ width: (100 * (item.value??0)) / maximum + '%' }} />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
const purposes = {
  index: '문서 색인 임베딩',
  web: '웹 질문 검색',
  mcp: 'MCP 질문 검색',
  topic_generation: '주제 후보 생성',
  topic_verification: '주제 근거 검증',
};
type DailyRow=UsageRow & {age:number;day:string};
const groups=Object.keys(purposes) as (keyof typeof purposes)[];
const seriesColor=(index:number)=>'var(--series-'+index+')';

function UsageTrend({rows}:{rows:DailyRow[]}){
  const {label,language,text}=useUiLocale();
  const [days,setDays]=useState(7);
  const [cost,setCost]=useState(false);
  const [age,setAge]=useState(0);
  const selected=rows.filter(r=>r.age<days);
  const format=(v:number)=>cost?usd(v):v.toLocaleString(language);
  const known=(row:DailyRow)=>cost?Number(row.priced)>0:Number(row.unknown)<Number(row.requests);
  const incomplete=selected.some(row=>cost?Number(row.priced)<Number(row.requests):Number(row.unknown)>0);
  const values=Array.from({length:days},()=>groups.map(()=>0));
  for(const row of selected){
    const k=groups.indexOf(row.purpose);
    if(k>=0&&known(row))values[days-1-row.age][k]+=Number(cost?row.usd:row.tokens);
  }
  const sum=(ns:number[])=>ns.reduce((a,b)=>a+b,0);
  const totals=groups.map((_,k)=>sum(values.map(day=>day[k])));
  const total=sum(totals),peak=Math.max(...values.map(sum))||1;
  const x=(i:number)=>600*i/(days-1);
  const point=(v:number,i:number)=>x(i)+','+(160-150*v/peak);
  const layers=groups.map((_,k)=>{
    const low=values.map(row=>sum(row.slice(0,k)));
    const high=values.map(row=>sum(row.slice(0,k+1)));
    return [...high.map(point),...low.map(point).reverse()].join(' ');
  });
  const date=selected.find(row=>row.age===age)?.day;
  const measured=selected.some(row=>row.age===age&&known(row));
  const title=label('일별 사용량','Daily usage');
  return <section className="usage-trend" aria-label={title}>
    <header><h3>{title}</h3>
      <div className="segmented-control" role="group" aria-label={label('지표','Metric')}>
        <button type="button" aria-pressed={!cost} onClick={()=>setCost(false)}>{label('토큰','Tokens')}</button>
        <button type="button" aria-pressed={cost} onClick={()=>setCost(true)}>{label('추정 비용','Est. cost')}</button>
      </div>
      <Dropdown label={label('조회 기간','Date range')} value={days} onChange={e=>{setDays(Number(e.target.value));setAge(0)}}>
        {[7,14,30].map(n=><option key={n} value={n}>{label('최근 '+n+'일','Last '+n+' days')}</option>)}
      </Dropdown>
    </header>
    {selected.some(known)?<div className="trend-body">
      <div><strong>{format(total)}</strong>
        <div className="trend-bar">{totals.map((v,k)=>v>0&&<span key={k} style={{flex:v,background:seriesColor(k)}}/>)}</div>
        {groups.map((purpose,k)=>selected.some(row=>row.purpose===purpose)&&
          <div className="trend-key" key={purpose}><i style={{background:seriesColor(k)}}/>{text(purposes[purpose])}
            <b>{selected.some(row=>row.purpose===purpose&&known(row))?format(totals[k]):'—'}</b></div>)}
      </div>
      <div>
        <svg viewBox="0 0 600 160" role="img" aria-label={title} onPointerMove={event=>{
          const box=event.currentTarget.getBoundingClientRect();
          setAge(Math.min(days-1,Math.max(0,Math.round((box.right-event.clientX)/box.width*(days-1)))));
        }}>
          {layers.map((points,k)=><polygon key={k} points={points} fill={seriesColor(k)} opacity=".82"/>)}
          <line x1={x(days-1-age)} x2={x(days-1-age)} y2="160" stroke="currentColor" strokeDasharray="4 3"/>
        </svg>
        <input type="range" min={0} max={days-1} value={days-1-age} aria-label={title} onChange={e=>setAge(days-1-Number(e.target.value))}/>
        <output>{date??(age?label(age+'일 전',age+' days ago'):label('오늘','Today'))} · {measured?format(sum(values[days-1-age])):label('기록 없음','No data')}</output>
      </div>
    </div>:<p>{label('이 기간에 집계된 자료가 없습니다.','No measurements for this period.')}</p>}
    <small>{label('한국 시간 기준 · 일별 집계 시작 이후의 기록만 표시합니다.','KST · Only recorded daily usage is included.')}
      {incomplete&&label(' 일부 요청은 집계에서 제외됐습니다.',' Some requests are unreported.')}</small>
  </section>
}

export function ModelUsage(){
  const [rows,setRows]=useState<UsageRow[]>();
  const [daily,setDaily]=useState<DailyRow[]>([]);
  const [error,fail]=useState('');
  const [tick,refresh]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    api('admin/indexing/usage',{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){setRows(value.usage);setDaily(value.daily??[])}
    }).catch(e=>{if(!controller.signal.aborted)fail(e.message)});
    return ()=>controller.abort();
  },[tick]);
  return <section className="admin index-operations">
    <header><h2><LocalizedUiText id="ui.rag-and-llm-token-usage"/></h2><button onClick={()=>{fail('');setRows(undefined);refresh(n=>n+1)}}><LocalizedUiText id="ui.refresh"/></button></header>
    {error?<p role="alert"><UiMessage text={error}/></p>:rows?<UsageReport rows={rows} daily={daily}/>:<p role="status"><LocalizedUiText id="ui.loading-usage"/></p>}
  </section>
}
function UsageReport({rows,daily}:{rows:UsageRow[];daily:DailyRow[]}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  const [selection,setSelection] = useState('');
  const keys = [...new Set(rows.map(row=>JSON.stringify([row.provider,row.model,row.dimensions])))];
  const chosen = keys.includes(selection) ? selection : '';
  const visible = chosen ? rows.filter(row=>JSON.stringify([row.provider,row.model,row.dimensions])===chosen) : rows;
  const total = (key:'tokens'|'usd'|'priced'|'requests') => visible.reduce((sum,row)=>sum+Number(row[key]),0);
  const partial=visible.some(r=>Number(r.unknown)>0);
  const tokens=total('tokens'), cost=total('usd'), priced=total('priced'), requests=total('requests');
  const stats = [
    ['누적 토큰',visible.some(r=>Number(r.unknown)<Number(r.requests))?tokens.toLocaleString()+'개'+(partial?' · 일부 미보고':''):'미보고'],
    ['추정 비용 (USD)',priced?usd(cost)+(priced<requests?' · 일부 미산정':''):'미산정'],
  ];

  const heading = localize('모델별 토큰 및 비용');
  function byPurpose(key:'tokens'|'usd') {
    return Object.entries(purposes).filter(([purpose])=>visible.some(r=>r.purpose===purpose)).map(([purpose,label])=>{
      const group=visible.filter(row=>row.purpose===purpose);
      return {label:localize(label),value:!group.some(row=>key==='usd'?Number(row.priced)>0:Number(row.unknown)<Number(row.requests))
        ? null : group.reduce((sum,row)=>sum+Number(row[key]),0)};
    });
  }
  return (
    <section aria-label={heading}>
      <p><LocalizedUiText id="ui.total-tokens-and-estimated-costs-for"/></p>
      {rows.length === 0 ? (
        <p><LocalizedUiText id="ui.no-requests-recorded-since-tracking-started"/></p>
      ) : (
        <>
          <label className="usage-filter"><LocalizedUiText id="ui.filter-by-model"/><Dropdown className="form-select" aria-label={localizedUi("ui.filter-by-model")} value={chosen} onChange={event=>setSelection(event.currentTarget.value)}>
              <option value=""><LocalizedUiText id="ui.all-models"/></option>
              {keys.map(key=>{
                const [provider,model,dimensions]=JSON.parse(key);
                return <option key={key} value={key}>{model} · {provider} · {dimensions ? dimensions+localizedUi("ui.dimensions") : localizedUi("ui.llm-inference")}</option>;
              })}
            </Dropdown>
          </label>
          <UsageTrend rows={daily.filter(row=>!chosen||JSON.stringify([row.provider,row.model,row.dimensions])===chosen)}/>
          <div className="usage-summary">
            {stats.map(([label,value])=><dl key={label}><dt>{localize(label)}</dt><dd>{value}</dd></dl>)}
          </div>
          <div className="metric-grid">
            <MetricBars title={localizedUi("ui.tokens-by-purpose")} unit={localizedUi("ui.items-2")} values={byPurpose('tokens')}/>
            <MetricBars title={localizedUi("ui.estimated-cost-by-purpose-usd")} format={usd} values={byPurpose('usd')}/>
          </div>
          <ul className="index-list index-grid">
            {visible.map((r) => (
              <li
                key={JSON.stringify([
                  r.provider,
                  r.model,
                  r.dimensions,
                  r.purpose,
                ])}
              >
                <div>
                  <strong>{r.model}</strong> · {r.provider} ·{' '}
                  {r.dimensions ? r.dimensions.toLocaleString()+localizedUi("ui.dimensions") : localizedUi("ui.llm-inference")}
                  <p>
                    {localize(purposes[r.purpose])}{' '}<LocalizedUiText id="ui.tokens"/> {Number(r.unknown)===Number(r.requests)?localizedUi("ui.not-reported"):Number(r.tokens).toLocaleString()+localizedUi("ui.items-2")} <LocalizedUiText id="ui.estimated-cost"/>{' '}
                    {Number(r.priced) ? usd(Number(r.usd)) : localizedUi("ui.not-estimated")}
                    {Number(r.priced)>0&&Number(r.priced)<Number(r.requests)&&localizedUi("ui.some-unestimated")}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          <small><LocalizedUiText id="ui.only-tokens-reported-by-model-providers"/></small>
        </>
      )}
    </section>
  );
}
type Result = {
  currentModel: string | null;
  roots?: { id: string; name: string }[];
  enabled: boolean;
  entries: Entry[];
  totals: Partial<Record<Entry['status'], number>>;
  nextOffset: number | null;
};

const statusGroups = [
  {title:'완료', statuses:['ready']},
  {title:'처리 중·대기', statuses:['pending','extracting','splitting','model_changed']},
  {title:'실패', statuses:['failed','extraction_failed']},
  {title:'미색인', statuses:['unindexed']},
  {title:'OCR 필요', statuses:['ocr']},
  {title:'HWP 추출 필요', statuses:['hwp']},
  {title:'압축파일', statuses:['archive']},
  {title:'암호화', statuses:['encrypted']},
  {title:'본문 없음·미설정', statuses:['empty','disabled']},
  {title:'미지원 형식',statuses:['missing']},
] as const;
type StatusGroup = typeof statusGroups[number];

export function IndexOperations({canRetry,openModels}: {canRetry:boolean;openModels?:()=>void}) {
  const {t:localizedUi,text:localize}=useUiLocale();

  const { label } = useDriveLocale();
  const path = canRetry ? 'admin/indexing' : 'team/indexing';
  const [root, setRoot] = useState('');
  const [roots, setRoots] = useState<NonNullable<Result['roots']>>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [group,setGroup]=useState<StatusGroup|null>(null);
  const [selected,select]=useState<Entry[]>([]);
  const [limit,setLimit]=useState(20);
  const listStart=useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = useCallback(async (next: number, selected:StatusGroup|null, signal?: AbortSignal) => {
    const query = new URLSearchParams({ offset: String(next),limit:String(limit) });
    query.set('view','index');
    if(selected)query.set('status',selected.statuses.join(','));
    if (root) query.set('root', root);
    let page: Result = await api(path + '?' + query, { signal });
    if(!signal?.aborted&&next>0&&!page.entries.length){
      next=0;query.set('offset','0');
      page=await api(path+'?'+query,{signal});
    }
    if (!signal?.aborted) {
      setRoots(page.roots ?? []);
      setResult(page);
      setOffset(next);
      setGroup(selected);
    }
  }, [path, root, limit]);
  const handleError = useCallback((error: Error & { status?: number }) => {
    if ((error.status === 401 || error.status === 403 || error.status === 404)) {
      setResult(null);
      setRoots([]);select([]);
      if (error.status === 404) setRoot('');
    }
    setError(error.message);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    select([]);
    void load(0, group, controller.signal)
      .catch((e) => {
        if (!controller.signal.aborted) handleError(e);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [handleError, load]);
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (e) {
      handleError(e as Error);
    } finally {
      setBusy(false);
    }
  }
  const groupCount=(g:StatusGroup)=>g.statuses.reduce((total,key)=>total+(result?.totals[key]??0),0);
  const count=group?groupCount(group):statusGroups.reduce((total,g)=>total+groupCount(g),0);
  const filter=(next:StatusGroup|null)=>void act(async()=>{await load(0,next);select([])});
  const eligible=(item:Entry)=>item.status==='unindexed'||item.status==='extraction_failed'||(item.status==='failed'&&result?.enabled);
  const available=result?.entries.filter(eligible)??[];
  const chosen=(item:Entry)=>selected.some(x=>x.id===item.id);
  function toggle(items:Entry[],checked:boolean){
    const ids=new Set(items.map(i=>i.id));
    select(current=>{
      const rest=current.filter(i=>!ids.has(i.id));
      return checked?[...rest,...items]:rest;
    });
  }
  function reprocess(){
    if(!selected.length||busy)return;
    if(!window.confirm('선택한 문서 '+selected.length+'개를 색인 대기열에 등록할까요? 본문이 임베딩 모델에 전송되며 비용이 발생할 수 있습니다. 암호화된 문서는 원본 검사 후 제외됩니다.'))return;
    void act(async()=>{
      const response=await post('admin/indexing/reprocess',{root:root||undefined,items:selected.map(({id,status,revision})=>({id,status,revision}))});
      select([]);
      setNotice('색인 대기열 등록 '+response.queued+'개 · 변경 또는 제외 '+response.skipped+'개');
      await load(0,group);
    });
  }
  const current=Math.floor(offset/limit)+1;
  const pages=Math.ceil(count/limit);
  const start=Math.max(1,Math.min(current-2,pages-4));
  function jump(n:number){
    if(busy||n===current||n<1||n>pages)return;
    void act(async()=>{
      await load((n-1)*limit,group);
      listStart.current?.scrollIntoView({block:'nearest'});
    });
  }
  const pager=pages>1&&<>
    <button aria-label={localizedUi("ui.first-page")} disabled={busy||current===1} onClick={()=>jump(1)}>«</button>
    <button aria-label={localizedUi("ui.previous-page")} disabled={busy||current===1} onClick={()=>jump(current-1)}>‹</button>
    {Array.from({length:Math.min(5,pages)},(_,i)=>start+i).map(n=><button
      key={n} aria-label={n+localizedUi("ui.page")} aria-current={n===current?'page':undefined}
      disabled={busy} onClick={()=>jump(n)}>{n}</button>)}
    <button aria-label={localizedUi("ui.next-page")} disabled={busy||current===pages} onClick={()=>jump(current+1)}>›</button>
    <button aria-label={localizedUi("ui.last-page")} disabled={busy||current===pages} onClick={()=>jump(pages)}>»</button>
  </>;
  return (
    <section className="admin index-operations">
      <header>
        <h2>{label('색인 현황','Indexing status')}</h2>
        <button disabled={busy} onClick={() => void act(async()=>{await load(offset,group);select([])})}><LocalizedUiText id="ui.refresh"/></button>
      </header>
        <label className="usage-filter">
          {label('저장소 루트', 'Storage root')}
          <Dropdown className="form-select" disabled={busy} value={root} onChange={(event) => {
            setResult(null);
            setBusy(true);
            setError('');
            setOffset(0);setRoot(event.currentTarget.value);
          }}>
            <option value="">{label('모든 팀 저장소', 'All team storage')}</option>
            {roots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Dropdown>
        </label>
      {canRetry && result?.entries.some(item=>item.status==='failed'&&item.reason==='Embedding HTTP 401') &&
        <section className="index-auth-warning" role="alert">
          <strong>{label('임베딩 API 인증 실패 (401)','Embedding API authentication failed (401)')}</strong>
          <p>{label('API 키가 만료되었거나 유효하지 않을 수 있습니다. AI 모델 설정에서 임베딩 키를 확인하고 ‘검증 후 저장’을 누른 뒤 실패한 문서를 재시도하세요. 같은 키를 쓰는 추론 모델도 확인하세요.', 'The API key may have expired or be invalid. Check the embedding key in AI model settings, verify and save it, then retry the failed documents. Check the inference model if it shares this key.')}</p>
          {openModels && <button type="button" onClick={openModels}>{label('AI 모델 설정 열기','Open AI model settings')}</button>}
        </section>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {notice && <p role="status"><UiMessage text={notice}/></p>}
      {busy && !result && <ContentSkeleton layout="indexing" label={localizedUi("ui.loading-indexing-status")} />}
      {result && !result.enabled && (
        <p><LocalizedUiText id="ui.configure-an-embedding-model-on-the"/></p>
      )}
      {result && <section className="metric-panel index-status-filter" data-summary="true"
        aria-label={root?localizedUi("ui.selected-root-indexing-status"):localizedUi("ui.all-document-indexing-status")}>
        <div className="index-filter-heading">
          <h3>{root?localizedUi("ui.selected-root-indexing-status"):localizedUi("ui.all-document-indexing-status")}</h3>
          {group&&<button type="button" disabled={busy} onClick={()=>filter(null)}><LocalizedUiText id="ui.view-all"/></button>}
        </div>
        <div className="index-status-cards">
          {statusGroups.map(g=><button type="button" key={g.title} data-tone={g.statuses[0]}
            aria-pressed={group===g} disabled={busy} onClick={()=>filter(group===g?null:g)}>
            <span>{localize(g.title)}</span><strong>{groupCount(g).toLocaleString()}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></strong>
          </button>)}
        </div>
      </section>}
      {canRetry&&result&&(available.length>0||selected.length>0)&&<div className="index-batch">
        <label><input type="checkbox" disabled={busy||!available.length||selected.length+available.filter(i=>!chosen(i)).length>500}
          checked={available.length>0&&available.every(chosen)} onChange={e=>toggle(available,e.target.checked)}/><LocalizedUiText id="ui.select-eligible-documents-on-this-page"/></label>
        {!!selected.length&&<button disabled={busy} onClick={()=>select([])}><LocalizedUiText id="ui.clear-selection"/></button>}
        <button className="primary" disabled={busy||!selected.length} onClick={reprocess}><LocalizedUiText id="ui.select"/> {selected.length}<LocalizedUiText id="ui.items-batch-reprocess" englishLeadingSpace/></button>
        <small><LocalizedUiText id="ui.select-up-to-500-documents-that"/></small>
      </div>}
      {result && !result.entries.length && <p role="status">{group?localize(group.title)+localizedUi("ui.documents-in-this-state"):localizedUi("ui.no-documents-to-display")}</p>}
      {result && result.entries.length > 0 && (
        <section className="operation-block" data-readonly={!canRetry||undefined}>
          <div className="index-page-heading" ref={listStart}>
            <h3><LocalizedUiText id="ui.indexing-status-by-document"/>{group&&<small> · {localize(group.title)}</small>}</h3>
            <span aria-live="polite">{offset+1}–{offset+result.entries.length} <LocalizedUiText id="ui.total-2"/> {count.toLocaleString()}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></span>
            <Dropdown className="form-select" aria-label={localizedUi("ui.items-per-page")} disabled={busy} value={limit}
              onChange={e=>{setBusy(true);setError('');setNotice('');setOffset(0);setResult(null);setLimit(Number(e.target.value))}}>
              {[20,50,100].map(n=><option key={n} value={n}>{n}<LocalizedUiText id="ui.per-page" englishLeadingSpace/></option>)}
            </Dropdown>
          </div>
          {pages>1&&<nav className="index-pager" aria-label={localizedUi("ui.index-list-top-pagination")}>{pager}</nav>}
          <div className="operation-column-head" aria-hidden="true"><span><LocalizedUiText id="ui.document"/></span><span><LocalizedUiText id="ui.indexing-status"/></span>{canRetry&&<span><LocalizedUiText id="ui.actions"/></span>}</div>
          <ul className="index-list operation-index-rows" aria-label={localizedUi("ui.indexing-status-by-document")}>
          {result.entries.map((item) => (
            <li key={item.id}>
              <div>
                {canRetry&&eligible(item)?<label className="index-check">
                  <input type="checkbox" aria-label={item.name+localizedUi("ui.select-for-reprocessing")} checked={chosen(item)}
                    disabled={busy||(!chosen(item)&&selected.length>=500)} onChange={e=>toggle([item],e.target.checked)}/>
                  <strong>{item.name}</strong>
                </label>:<strong>{item.name}</strong>}
                {item.location.length > 0 && (
                  <small className="index-location">
                    {item.location.join(' / ')}
                  </small>
                )}
                {item.reason && <small>{item.reason==='Embedding HTTP 401' ? label('인증 실패 · 임베딩 API 키 만료 여부 확인 (401)','Authentication failed · Check embedding API key expiry (401)') : item.reason}</small>}
              </div>
              <div className="operation-row-status">
                <span className="operation-state">
                  {localize(indexLabels[item.status])}
                  {item.passages !== null &&
                    localizedUi("ui.0-1-passages", item.indexed, item.passages)}
                </span>
              </div>
              {canRetry && <div className="operation-row-action">
              {(item.status === 'extraction_failed' ||
                (result.enabled && item.status === 'failed')) && (
                <button
                  disabled={busy}
                  aria-label={item.name + localizedUi("ui.retry-2")}
                  onClick={() =>
                    void act(async () => {
                      await post('admin/indexing/' + item.id + '/retry', {
                        stage:
                          item.status === 'failed' ? 'index' : 'extraction',
                      });
                      select([]);await load(offset,group);
                      setNotice(item.name + ' 재시도를 대기열에 등록했습니다.');
                    })
                  }
                ><LocalizedUiText id="ui.retry"/></button>
              )}
              </div>}
            </li>
          ))}
        </ul></section>
      )}
      {result&&pages>1&&<nav className="index-pager" aria-label={localizedUi("ui.index-list-bottom-pagination")}>{pager}</nav>}
    </section>
  );
}
