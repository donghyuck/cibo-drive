import { LoadingStatus } from './loading-status';
import { createContext, useContext, useEffect, useState } from 'react';
import { api, post } from './drive-api';
import { useDriveLocale } from './drive-language';

export const catalogLabels = {
  book: '도서',
  proposal: '제안서',
  development: '개발 산출물',
  design: '개발 산출물 › 설계서',
  specification: '개발 산출물 › 명세서',
  test_report: '개발 산출물 › 시험·검증 보고서',
  meeting: '회의록',
  operations: '운영 문서',
  unclassified: '미분류',
} as const;
export type CatalogType = string;
export type CatalogTypeDefinition = {id: string; name: string; description: string; terms: string[]; active: boolean};
export const CatalogTypes = createContext<CatalogTypeDefinition[]>([]);
export function useCatalogLabel() {
  const definitions = useContext(CatalogTypes);
  return (id = 'unclassified') => {
    const name = definitions.find(type=>type.id===id)?.name ?? catalogLabels[id as keyof typeof catalogLabels] ?? id;
    if (definitions.length && ['design','specification','test_report'].includes(id)) {
      return (definitions.find(type=>type.id==='development')?.name ?? catalogLabels.development)+' › '+name;
    }
    return name;
  };
}
export function keywordKey(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase();
}
export function matchesCatalog(
  actual: CatalogType | undefined,
  requested: string,
) {
  const type = actual ?? 'unclassified';
  return (
    !requested ||
    type === requested ||
    (requested === 'development' &&
      ['design', 'specification', 'test_report'].includes(type))
  );
}
export function CatalogOptions({assigning = false, activeOnly = false, current}: {
  assigning?: boolean;
  activeOnly?: boolean;
  current?: string;
} = {}) {
  const definitions = useContext(CatalogTypes);
  const label = useCatalogLabel();
  const ids = definitions.length || activeOnly
    ? definitions.filter(type=>type.active || (!activeOnly && (!assigning || type.id===current))).map(type=>type.id)
    : Object.keys(catalogLabels);
  return <>{ids.map(id=><option key={id} value={id}>
    {label(id)}{definitions.find(type=>type.id===id)?.active===false ? ' (비활성)' : ''}
  </option>)}</>;
}
export function FileKeywords({keywords}: {keywords?: string[] | null}) {
  if (!keywords?.length) return null;
  const visible = keywords.slice(0, 3);
  return <span className="file-keywords">
    {visible.map(keyword=><span key={keyword} className="file-keyword" title={keyword}>{keyword}</span>)}
  </span>;
}

type EvidenceExcerpt = {text: string; previewUrl: string; unit: string; start: number};
type Catalog = {
  name: string;
  type: CatalogType;
  manualType: CatalogType | null;
  project: string | null;
  ready: boolean;
  topics: string[];
  keywords: string[];
  queued: boolean;
  canReprocess: boolean;
  catalogError?: string;
  extracts: EvidenceExcerpt[];
  bibliography?: {title:string|null;author:string|null;isbn:string|null;publisher?:string|null;candidates?:string[];titleAliases?:string[];publisherSource?:{provider:string;url:string};relatedEdition?:{isbn:string;provider:string;url:string};external?:{provider:string;url:string;subjects:string[];kdc?:string};isbnSource?:'imprint'|'epubMetadata'|'external'|null;evidence:EvidenceExcerpt|null};
  topicEvidence?: {label: string; evidence: EvidenceExcerpt[]}[];
  topicModelOutcome?: 'verified' | 'no_evidence' | 'unavailable' | null;
};
export function DocumentCatalog({
  fileId,
  canClassify,
  onSaved,
  compact = false,
}: {
  fileId: string;
  canClassify: boolean;
  onSaved?: () => void;
  compact?: boolean;
}) {
  const label = useCatalogLabel();
  const {label:localeLabel} = useDriveLocale();
  const definitions = useContext(CatalogTypes);
  const [data, setData] = useState<Catalog>();
  const [type, setType] = useState('');
  const [project, setProject] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reprocessing,setReprocessing] = useState(false);
  const path = 'files/' + encodeURIComponent(fileId) + '/catalog';
  useEffect(() => {
    const controller = new AbortController();
    void api(path, { signal: controller.signal })
      .then((value: Catalog) => {
        if (!controller.signal.aborted) {
          setData(value);
          setType(value.manualType ?? '');
          setProject(value.project ?? '');
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [path]);

  const queued = data?.queued === true;
  useEffect(()=>{
    if (!queued) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const value: Catalog = await api(path,{signal:controller.signal});
        if (controller.signal.aborted) return;
        setData(value);
        if (value.queued) timer = setTimeout(check,2000);
      } catch (error) {
        if (!controller.signal.aborted) setError((error as Error).message);
      }
    }
    timer = setTimeout(check,2000);
    return ()=>{controller.abort(); clearTimeout(timer);};
  },[queued,path]);

  const definition = compact && data ? definitions.find(type=>type.id===data.type) : undefined;
  const extracts = compact ? data?.extracts.slice(0,1) : data?.extracts;
  return (
    <section className={compact ? 'catalog-panel catalog-panel-compact' : 'catalog-panel'}
      aria-label={localeLabel('자료 분류와 요약','Classification and summary')}>
      {loading && <LoadingStatus>자료 정보를 불러오는 중…</LoadingStatus>}
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          {compact ? <>
            <dl className="file-information-fields">
              <dt>{localeLabel('자료 분류','Document type')}</dt><dd>{label(data.type)}</dd>
              {data.project && <><dt>{localeLabel('프로젝트','Project')}</dt><dd>{data.project}</dd></>}
            </dl>
            {definition?.description && <p className="type-description">{definition.description}</p>}
          </> : <p><strong>{label(data.type)}</strong>{data.project && ' · ' + data.project}</p>}
          {data.queued && <LoadingStatus>자료 분류와 키워드를 다시 처리하는 중…</LoadingStatus>}
          {data.catalogError && <p role="alert">{data.catalogError}</p>}
          {data.bibliography && (data.bibliography.title || data.bibliography.author || data.bibliography.publisher || data.bibliography.isbn || data.bibliography.candidates?.length) &&
            <dl className="file-information-fields">
              {data.bibliography.title && <><dt>{localeLabel('서명','Title')}</dt><dd>{data.bibliography.title}</dd></>}
              {!!data.bibliography.titleAliases?.length && <><dt>{localeLabel('검색용 서명','Search title aliases')}</dt><dd>{data.bibliography.titleAliases.join(' · ')}</dd></>}
              {data.bibliography.author && <><dt>{localeLabel('저자','Author')}</dt><dd>{data.bibliography.author}</dd></>}
              {data.bibliography.publisher && <><dt>{localeLabel('출판사','Publisher')}</dt><dd>{data.bibliography.publisher}{data.bibliography.publisherSource && <> · <a href={data.bibliography.publisherSource.url} target="_blank" rel="noreferrer">{data.bibliography.publisherSource.provider}</a></>}</dd></>}
              {data.bibliography.relatedEdition && <><dt>{localeLabel('관련 판본 후보','Related edition candidate')}</dt>
                <dd><a href={data.bibliography.relatedEdition.url} target="_blank" rel="noreferrer">{data.bibliography.relatedEdition.provider} · {data.bibliography.relatedEdition.isbn}</a></dd></>}
              {data.bibliography.external && <>
                <dt>{localeLabel('서지정보 출처','Bibliographic source')}</dt><dd><a href={data.bibliography.external.url} target="_blank" rel="noreferrer">{data.bibliography.external.provider}</a></dd>
                {data.bibliography.external.kdc && <><dt>KDC</dt><dd>{data.bibliography.external.kdc}</dd></>}
                {!!data.bibliography.external.subjects.length && <><dt>{localeLabel('외부 주제어','External subjects')}</dt><dd>{data.bibliography.external.subjects.join(' · ')}</dd></>}
              </>}
              {!data.bibliography.isbn && !!data.bibliography.candidates?.length &&
                <><dt>{localeLabel('ISBN 확인 필요','ISBN needs confirmation')}</dt><dd>{data.bibliography.candidates.join(' · ')}</dd></>}
              {data.bibliography.isbn && <><dt>ISBN</dt><dd>{data.bibliography.isbn}{' '}
                {data.bibliography.isbnSource==='epubMetadata' && <small>{localeLabel('EPUB 파일 정보','EPUB file metadata')}</small>}
                {data.bibliography.evidence && <a href={data.bibliography.evidence.previewUrl} target="_blank" rel="noreferrer">{localeLabel('원문 근거','Source passage')}</a>}
              </dd></>}
            </dl>}
          <div className="catalog-keywords">
            <strong>{localeLabel('핵심 키워드','Keywords')}</strong>
            {data.keywords?.length
              ? <ul>{data.keywords.map(keyword=><li key={keyword}>{keyword}</li>)}</ul>
              : <p>{localeLabel('추출된 키워드가 없습니다.','No keywords extracted.')}</p>}
          </div>
          {canClassify && !data.canReprocess && <p>재처리에 사용할 본문이 없습니다.</p>}
          {canClassify && data.catalogError && data.canReprocess && <button type="button" disabled={reprocessing} onClick={async ()=>{
            setReprocessing(true);
            setError('');
            try {
              await post('admin/catalog/reprocess',{fileIds:[fileId]});
              setData(await api(path));
            } catch (error) { setError((error as Error).message); }
            finally { setReprocessing(false); }
          }}>자료 분류 다시 시도</button>}
          {data.topics.length > 0 && <p>{localeLabel('주제','Topics')} {data.topics.join(' · ')}</p>}
          {canClassify && data.topicModelOutcome==='unavailable' &&
            <p role="status">{localeLabel('주제 모델 요청을 완료하지 못해 기존 규칙 결과를 표시합니다.','Topic model request was unavailable. Showing the rule-based result.')}</p>}
          {canClassify && data.topicModelOutcome==='no_evidence' &&
            <p role="status">{localeLabel('모델이 확인한 주제가 없어 기존 규칙 결과를 표시합니다.','The model found no supported topic. Showing the rule-based result.')}</p>}
          {!!data.topicEvidence?.length && <details>
            <summary>{localeLabel('주제별 원문 근거','Source evidence by topic')}</summary>
            {data.topicEvidence.map(topic=><section key={topic.label}>
              <h3>{topic.label}</h3>
              <ul>{topic.evidence.map((hit,index)=><li key={hit.previewUrl}>
                <p>{hit.text}</p>
                <a href={hit.previewUrl} target="_blank" rel="noopener noreferrer">
                  {localeLabel('원문 근거','Source passage')} {index+1}
                </a>
              </li>)}</ul>
            </section>)}
          </details>}
          {compact && <h3>{localeLabel('요약·대표 발췌','Summary excerpt')}</h3>}
          {extracts?.length ? (
            <ul>
              {extracts.map((hit, index) => (
                <li key={index}>
                  <p>{hit.text}</p>
                  <a
                    href={hit.previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {compact ? localeLabel('원문 위치 열기','Open source location') : '근거 ' + (index + 1) + ' 열기'}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {data.ready
                ? localeLabel('표시할 대표 발췌가 없습니다.','No representative excerpt.')
                : localeLabel('아직 대표 발췌를 준비하지 못했습니다.','The excerpt is not available yet.')}
            </p>
          )}
          {canClassify && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (busy) return;
                setBusy(true);
                setError('');
                setNotice('');
                void post(path, {
                  documentType: type || null,
                  project: project.trim() || null,
                })
                  .then(() => api(path))
                  .then((value: Catalog) => {
                    setData(value);
                    setNotice('자료 분류를 저장했습니다.');
                    onSaved?.();
                  })
                  .catch((e) => setError(e.message))
                  .finally(() => setBusy(false));
              }}
            >
              <label>
                자료 유형 지정{' '}
                <select className="form-select" value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="">자동 분류 사용</option>
                  <CatalogOptions assigning current={type} />
                </select>
              </label>
              <label>
                프로젝트{' '}
                <input
                  maxLength={80}
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                />
              </label>
              <button disabled={busy}>자료 분류 저장</button>
            </form>
          )}
          {notice && <p role="status">{notice}</p>}
        </>
      )}
    </section>
  );
}
