import { SettingSwitch } from './setting-switch';
import { ContentSkeleton } from './content-skeleton';
import { useCallback, useEffect, useState } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';

export const indexLabels = {
  extraction_failed: '본문 추출 실패',
  empty: '추출할 본문 없음',
  missing: '본문 처리 정보 없음',
  extracting: '본문 추출 대기 또는 처리 중',
  splitting: '검색 문단 생성 대기',
  failed: '임베딩 실패',
  disabled: '임베딩 모델 미설정',
  ready: '색인 완료',
  model_changed: '모델 변경으로 재색인 대기',
  pending: '임베딩 대기 또는 처리 중',
};
type Entry = {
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
  values, format, summary=false,
}: {
  summary?: boolean;
  title: string;
  unit?: string;
  format?: (value:number) => string;
  values: Metric[];
}) {
  const maximum = Math.max(...values.map((item) => item.value ?? 0), Number.EPSILON);
  return (
    <section className="metric-panel" data-summary={summary} aria-label={title}>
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
            {!summary && <dd
              className="metric-track"
              data-tone={item.tone}
              aria-hidden="true"
            >
              <span style={{ width: (100 * (item.value??0)) / maximum + '%' }} />
            </dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}
const purposes = {
  index: '문서 색인',
  web: '웹 질문 검색',
  mcp: 'MCP 질문 검색',
  topic_generation: '주제 후보 생성',
  topic_verification: '주제 근거 검증',
};
function UsageReport({
  rows,
  model,
}: {
  rows: UsageRow[];
  model: string | null;
}) {
  const [selection,setSelection] = useState('');
  const keys = [...new Set(rows.map(row=>JSON.stringify([row.provider,row.model,row.dimensions])))];
  const chosen = keys.includes(selection) ? selection : '';
  const visible = chosen ? rows.filter(row=>JSON.stringify([row.provider,row.model,row.dimensions])===chosen) : rows;
  const total = (key:'tokens'|'usd'|'priced'|'requests') => visible.reduce((sum,row)=>sum+Number(row[key]),0);
  const tokens=total('tokens'), cost=total('usd'), priced=total('priced'), requests=total('requests');
  const stats = [
    ['요청',requests.toLocaleString()+'건'],
    ['보고된 누적 토큰',tokens.toLocaleString()+'개'],
    ['추정 비용',priced?usd(cost):'미산정'],
    ['비용 미산정',(requests-priced).toLocaleString()+'건'],
  ];
  const hasTopicUsage = rows.some(row=>row.dimensions===0);
  const heading = hasTopicUsage ? '모델 사용량' : '임베딩 사용량';
  function byPurpose(key:'requests'|'tokens'|'usd') {
    return Object.entries(purposes).filter(([purpose])=>hasTopicUsage || !purpose.startsWith('topic_')).map(([purpose,label])=>{
      const group=visible.filter(row=>row.purpose===purpose);
      return {label,value:key==='usd'&&!group.some(row=>Number(row.priced)>0)
        ? null : group.reduce((sum,row)=>sum+Number(row[key]),0)};
    });
  }
  return (
    <section aria-label={heading}>
      <h2>{heading}</h2>
      <p>현재 색인 모델 · {model ?? '미설정'}</p>
      {rows.length === 0 ? (
        <p>집계를 시작한 뒤 기록된 요청이 없습니다.</p>
      ) : (
        <>
          <label className="usage-filter">모델 필터
            <select className="form-select" aria-label="모델 필터" value={chosen} onChange={event=>setSelection(event.currentTarget.value)}>
              <option value="">전체 모델</option>
              {keys.map(key=>{
                const [provider,model,dimensions]=JSON.parse(key);
                return <option key={key} value={key}>{model} · {provider} · {dimensions ? dimensions+'차원' : '주제 모델'}</option>;
              })}
            </select>
          </label>
          <div className="usage-summary">
            {stats.map(([label,value])=><dl key={label}><dt>{label}</dt><dd>{value}</dd></dl>)}
          </div>
          <div className="metric-grid">
            <MetricBars title="용도별 요청" unit="건" values={byPurpose('requests')}/>
            <MetricBars title="용도별 보고 토큰" unit="개" values={byPurpose('tokens')}/>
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
                  {r.dimensions ? r.dimensions.toLocaleString()+'차원' : '주제 모델'}
                  <p>
                    {purposes[r.purpose]}{' '}
                    · 요청 {Number(r.requests).toLocaleString()}건 · 보고된 토큰{' '}
                    {Number(r.tokens).toLocaleString()}개 · 추정 비용{' '}
                    {Number(r.priced) ? usd(Number(r.usd)) : '미산정'}
                    {Number(r.unknown) > 0 &&
                      ' · 토큰 미보고 ' + r.unknown + '건'}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          <small>
            이 공간에서 집계한 모델 요청 기준입니다. 비용은 요청 당시 단가로
            계산한 USD 추정치입니다.
          </small>
        </>
      )}
    </section>
  );
}
type Result = {
  isbnEnrichment?: boolean;
  currentModel: string | null;
  usage?: UsageRow[];
  roots?: { id: string; name: string }[];
  enabled: boolean;
  entries: Entry[];
  totals: Partial<Record<Entry['status'], number>>;
  nextOffset: number | null;
};

export function IndexOperations({ team = false }: { team?: boolean }) {
  const { label } = useDriveLocale();
  const path = team ? 'team/indexing' : 'admin/indexing';
  const [root, setRoot] = useState('');
  const [roots, setRoots] = useState<NonNullable<Result['roots']>>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = useCallback(async (next: number, signal?: AbortSignal) => {
    const query = new URLSearchParams({ offset: String(next) });
    if (root) query.set('root', root);
    const page: Result = await api(path + '?' + query, { signal });
    if (!signal?.aborted) {
      setRoots(page.roots ?? []);
      setResult(page);
      setOffset(next);
    }
  }, [path, root]);
  const handleError = useCallback((error: Error & { status?: number }) => {
    if (team && (error.status === 401 || error.status === 403 || error.status === 404)) {
      setResult(null);
      setRoots([]);
      if (error.status === 404) setRoot('');
    }
    setError(error.message);
  }, [team]);
  useEffect(() => {
    const controller = new AbortController();
    void load(0, controller.signal)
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
  return (
    <section className="admin index-operations">
      <header>
        <h2>{team ? label('팀 색인 현황', 'Team indexing status') : label('색인과 사용량', 'Indexing and usage')}</h2>
        <button disabled={busy} onClick={() => void act(() => load(offset))}>
          새로고침
        </button>
      </header>
      {team && (
        <label className="usage-filter">
          {label('저장소 루트', 'Storage root')}
          <select className="form-select" disabled={busy} value={root} onChange={(event) => {
            setResult(null);
            setBusy(true);
            setError('');
            setRoot(event.currentTarget.value);
          }}>
            <option value="">{label('모든 팀 저장소', 'All team storage')}</option>
            {roots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !result && <ContentSkeleton layout="indexing" label="색인 상태를 불러오는 중…" />}
      {!team && typeof result?.isbnEnrichment === 'boolean' && <section className="operation-block">
        <h3>{label('도서 정보 보강','Book metadata enrichment')}</h3>
        <SettingSwitch label={label('ISBN으로 외부 서지정보 조회','Look up book metadata by ISBN')}
          description={label('모든 팀의 신규 추출·재추출에 적용합니다. 외부 서비스에는 ISBN만 전송합니다.',
            'Applies to new and reprocessed books across teams. Only the ISBN is sent to external services.')}
          checked={result.isbnEnrichment} disabled={busy} onChange={event => {
          const enabled = event.currentTarget.checked;
          setResult(current => current && {...current,isbnEnrichment:enabled});
          void act(async () => {
            try {
              await post('admin/indexing/isbn-enrichment',{enabled});
            } catch (error) {
              setResult(current => current && {...current,isbnEnrichment:!enabled});
              throw error;
            }
            setNotice(label('ISBN 보강 설정을 저장했습니다.','ISBN enrichment setting saved.'));
          });
        }} />
      </section>}
      {result && !result.enabled && (
        <p>서버에 임베딩 모델을 설정하면 임베딩 대기열을 처리합니다.</p>
      )}
      {result && <MetricBars summary title={root ? '선택한 루트의 색인 상태' : '전체 문서 색인 상태'} unit="개" values={[
        {label:'완료',value:result.totals.ready??0},
        {label:'처리 중·대기',value:(result.totals.pending??0)+(result.totals.extracting??0)+(result.totals.splitting??0)+(result.totals.model_changed??0),tone:'pending'},
        {label:'실패',value:(result.totals.failed??0)+(result.totals.extraction_failed??0),tone:'failed'},
        {label:'본문 없음·미설정',value:(result.totals.empty??0)+(result.totals.missing??0)+(result.totals.disabled??0)},
      ]}/>}
      {result?.usage && (
        <UsageReport rows={result.usage} model={result.currentModel} />
      )}
      {result && result.entries.length === 0 && <p>표시할 문서가 없습니다.</p>}
      {result && result.entries.length > 0 && (
        <section className="operation-block">
          <header><h3>문서별 색인 상태</h3></header>
          <div className="operation-column-head" aria-hidden="true"><span>문서</span><span>색인 상태</span><span>작업</span></div>
          <ul className="index-list index-grid operation-index-rows" aria-label="문서별 색인 상태">
          {result.entries.map((item) => (
            <li key={item.id}>
              <div>
                <strong>{item.name}</strong>
                {item.location.length > (team ? 0 : 1) && (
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
              <div className="operation-row-action">
              {!team && (item.status === 'extraction_failed' ||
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
                      await load(0);
                      setNotice(item.name + ' 재시도를 대기열에 등록했습니다.');
                    })
                  }
                >
                  재시도
                </button>
              )}
              </div>
            </li>
          ))}
        </ul></section>
      )}
      {result && (offset > 0 || result.nextOffset !== null) && (
        <footer className="actions">
          <button
            disabled={busy || !offset}
            onClick={() => void act(() => load(Math.max(0, offset - 50)))}
          >
            이전
          </button>
          <button
            disabled={busy || result.nextOffset === null}
            onClick={() => {
              if (result.nextOffset !== null)
                void act(() => load(result.nextOffset!));
            }}
          >
            다음
          </button>
        </footer>
      )}
    </section>
  );
}
