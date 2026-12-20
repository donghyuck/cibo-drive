import { ContentSkeleton } from './content-skeleton';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';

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
  const maximum = Math.max(...values.map((item) => item.value ?? 0), Number.EPSILON);
  return (
    <section className="metric-panel" data-summary={false} aria-label={title}>
      <h3>{title}</h3>
      <dl>
        {values.map((item) => (
          <div key={item.label} data-tone={item.tone}>
            <dt>
              <span>{item.label}</span>
              <strong>
                {item.value === null ? '미산정' : format ? format(item.value) : item.value.toLocaleString()+(unit??'')}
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
export function ModelUsage(){
  const [rows,setRows]=useState<UsageRow[]>();
  const [error,fail]=useState('');
  const [tick,refresh]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    api('admin/indexing/usage',{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted)setRows(value.usage);
    }).catch(e=>{if(!controller.signal.aborted)fail(e.message)});
    return ()=>controller.abort();
  },[tick]);
  return <section className="admin index-operations">
    <header><h2>RAG 및 LLM 토큰 사용량</h2><button onClick={()=>{fail('');setRows(undefined);refresh(n=>n+1)}}>새로고침</button></header>
    {error?<p role="alert">{error}</p>:rows?<UsageReport rows={rows}/>:<p role="status">사용량을 불러오는 중…</p>}
  </section>
}
function UsageReport({rows}:{rows:UsageRow[]}) {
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

  const heading = '모델별 토큰 및 비용';
  function byPurpose(key:'tokens'|'usd') {
    return Object.entries(purposes).filter(([purpose])=>visible.some(r=>r.purpose===purpose)).map(([purpose,label])=>{
      const group=visible.filter(row=>row.purpose===purpose);
      return {label,value:!group.some(row=>key==='usd'?Number(row.priced)>0:Number(row.unknown)<Number(row.requests))
        ? null : group.reduce((sum,row)=>sum+Number(row[key]),0)};
    });
  }
  return (
    <section aria-label={heading}>
      <p>현재 팀의 문서 색인, 질문 검색 및 LLM 추론에 사용한 누적 토큰과 추정 비용입니다.</p>
      {rows.length === 0 ? (
        <p>집계를 시작한 뒤 기록된 요청이 없습니다.</p>
      ) : (
        <>
          <label className="usage-filter">모델 필터
            <select className="form-select" aria-label="모델 필터" value={chosen} onChange={event=>setSelection(event.currentTarget.value)}>
              <option value="">전체 모델</option>
              {keys.map(key=>{
                const [provider,model,dimensions]=JSON.parse(key);
                return <option key={key} value={key}>{model} · {provider} · {dimensions ? dimensions+'차원' : 'LLM 추론'}</option>;
              })}
            </select>
          </label>
          <div className="usage-summary">
            {stats.map(([label,value])=><dl key={label}><dt>{label}</dt><dd>{value}</dd></dl>)}
          </div>
          <div className="metric-grid">
            <MetricBars title="용도별 토큰" unit="개" values={byPurpose('tokens')}/>
            <MetricBars title="용도별 추정 비용 (USD)" format={usd} values={byPurpose('usd')}/>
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
                  {r.dimensions ? r.dimensions.toLocaleString()+'차원' : 'LLM 추론'}
                  <p>
                    {purposes[r.purpose]}{' '}
                    · 토큰 {Number(r.unknown)===Number(r.requests)?'미보고':Number(r.tokens).toLocaleString()+'개'} · 추정 비용{' '}
                    {Number(r.priced) ? usd(Number(r.usd)) : '미산정'}
                    {Number(r.priced)>0&&Number(r.priced)<Number(r.requests)&&' · 일부 미산정'}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          <small>
            모델 제공자가 보고한 토큰만 집계합니다. 비용은 요청 당시 단가로
            계산한 USD 추정치입니다.
          </small>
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

export function IndexOperations({canRetry}: {canRetry:boolean}) {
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
    <button aria-label="첫 페이지" disabled={busy||current===1} onClick={()=>jump(1)}>«</button>
    <button aria-label="이전 페이지" disabled={busy||current===1} onClick={()=>jump(current-1)}>‹</button>
    {Array.from({length:Math.min(5,pages)},(_,i)=>start+i).map(n=><button
      key={n} aria-label={n+'페이지'} aria-current={n===current?'page':undefined}
      disabled={busy} onClick={()=>jump(n)}>{n}</button>)}
    <button aria-label="다음 페이지" disabled={busy||current===pages} onClick={()=>jump(current+1)}>›</button>
    <button aria-label="마지막 페이지" disabled={busy||current===pages} onClick={()=>jump(pages)}>»</button>
  </>;
  return (
    <section className="admin index-operations">
      <header>
        <h2>{label('색인 현황','Indexing status')}</h2>
        <button disabled={busy} onClick={() => void act(async()=>{await load(offset,group);select([])})}>
          새로고침
        </button>
      </header>
        <label className="usage-filter">
          {label('저장소 루트', 'Storage root')}
          <select className="form-select" disabled={busy} value={root} onChange={(event) => {
            setResult(null);
            setBusy(true);
            setError('');
            setOffset(0);setRoot(event.currentTarget.value);
          }}>
            <option value="">{label('모든 팀 저장소', 'All team storage')}</option>
            {roots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !result && <ContentSkeleton layout="indexing" label="색인 상태를 불러오는 중…" />}
      {result && !result.enabled && (
        <p>서버에 임베딩 모델을 설정하면 임베딩 대기열을 처리합니다.</p>
      )}
      {result && <section className="metric-panel index-status-filter" data-summary="true"
        aria-label={root?'선택한 루트의 색인 상태':'전체 문서 색인 상태'}>
        <div className="index-filter-heading">
          <h3>{root?'선택한 루트의 색인 상태':'전체 문서 색인 상태'}</h3>
          {group&&<button type="button" disabled={busy} onClick={()=>filter(null)}>전체 보기</button>}
        </div>
        <div className="index-status-cards">
          {statusGroups.map(g=><button type="button" key={g.title} data-tone={g.statuses[0]}
            aria-pressed={group===g} disabled={busy} onClick={()=>filter(group===g?null:g)}>
            <span>{g.title}</span><strong>{groupCount(g).toLocaleString()}개</strong>
          </button>)}
        </div>
      </section>}
      {canRetry&&result&&(available.length>0||selected.length>0)&&<div className="index-batch">
        <label><input type="checkbox" disabled={busy||!available.length||selected.length+available.filter(i=>!chosen(i)).length>500}
          checked={available.length>0&&available.every(chosen)} onChange={e=>toggle(available,e.target.checked)}/>이 페이지 처리 가능 문서 선택</label>
        {!!selected.length&&<button disabled={busy} onClick={()=>select([])}>선택 해제</button>}
        <button className="primary" disabled={busy||!selected.length} onClick={reprocess}>선택 {selected.length}개 일괄 재처리</button>
        <small>미색인 및 실패 문서만 최대 500개까지 선택할 수 있습니다. 암호화 여부는 추출 시 확인합니다.</small>
      </div>}
      {result && !result.entries.length && <p role="status">{group?group.title+' 상태의 문서가 없습니다.':'표시할 문서가 없습니다.'}</p>}
      {result && result.entries.length > 0 && (
        <section className="operation-block" data-readonly={!canRetry||undefined}>
          <div className="index-page-heading" ref={listStart}>
            <h3>문서별 색인 상태{group&&<small> · {group.title}</small>}</h3>
            <span aria-live="polite">{offset+1}–{offset+result.entries.length} / 전체 {count.toLocaleString()}개</span>
            <select className="form-select" aria-label="페이지당 표시 개수" disabled={busy} value={limit}
              onChange={e=>{setBusy(true);setError('');setNotice('');setOffset(0);setResult(null);setLimit(Number(e.target.value))}}>
              {[20,50,100].map(n=><option key={n} value={n}>{n}개씩</option>)}
            </select>
          </div>
          {pages>1&&<nav className="index-pager" aria-label="색인 목록 상단 페이지">{pager}</nav>}
          <div className="operation-column-head" aria-hidden="true"><span>문서</span><span>색인 상태</span>{canRetry&&<span>작업</span>}</div>
          <ul className="index-list operation-index-rows" aria-label="문서별 색인 상태">
          {result.entries.map((item) => (
            <li key={item.id}>
              <div>
                {canRetry&&eligible(item)?<label className="index-check">
                  <input type="checkbox" aria-label={item.name+' 재처리 선택'} checked={chosen(item)}
                    disabled={busy||(!chosen(item)&&selected.length>=500)} onChange={e=>toggle([item],e.target.checked)}/>
                  <strong>{item.name}</strong>
                </label>:<strong>{item.name}</strong>}
                {item.location.length > 0 && (
                  <small className="index-location">
                    {item.location.join(' / ')}
                  </small>
                )}
                {item.reason && <small>{item.reason}</small>}
              </div>
              <div className="operation-row-status">
                <span className="operation-state">
                  {indexLabels[item.status]}
                  {item.passages !== null &&
                    ` · ${item.indexed}/${item.passages} 문단`}
                </span>
              </div>
              {canRetry && <div className="operation-row-action">
              {(item.status === 'extraction_failed' ||
                (result.enabled && item.status === 'failed')) && (
                <button
                  disabled={busy}
                  aria-label={item.name + ' 재시도'}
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
                >
                  재시도
                </button>
              )}
              </div>}
            </li>
          ))}
        </ul></section>
      )}
      {result&&pages>1&&<nav className="index-pager" aria-label="색인 목록 하단 페이지">{pager}</nav>}
    </section>
  );
}
