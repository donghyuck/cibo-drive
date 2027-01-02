import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, useDriveLocale as useUiLocale, UiText as LocalizedUiText, useDriveLocale } from '../../shared/i18n/drive-language';
import { LoadingStatus } from './loading-status';
import { createContext, useContext, useEffect, useState } from 'react';
import { api, post } from '../../shared/api/drive-api';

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
import type { CatalogType } from '../../shared/types/drive';
export type { CatalogType } from '../../shared/types/drive';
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
  const {t:localizedUi}=useUiLocale();

  const definitions = useContext(CatalogTypes);
  const label = useCatalogLabel();
  const ids = definitions.length || activeOnly
    ? definitions.filter(type=>type.active || (!activeOnly && (!assigning || type.id===current))).map(type=>type.id)
    : Object.keys(catalogLabels);
  return <>{ids.map(id=><option key={id} value={id}>
    {label(id)}{definitions.find(type=>type.id===id)?.active===false ? localizedUi("ui.inactive") : ''}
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
  const {t:localizedUi}=useUiLocale();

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
      aria-label={localeLabel(localizedUi("ui.classification-and-summary-2"),'Classification and summary')}>
      {loading && <LoadingStatus><LocalizedUiText id="ui.loading-document-information"/></LoadingStatus>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      {data && (
        <>
          {compact ? <>
            <dl className="file-information-fields">
              <dt>{localeLabel(localizedUi("ui.classification"),'Document type')}</dt><dd>{label(data.type)}</dd>
              {data.project && <><dt>{localeLabel(localizedUi("ui.project"),'Project')}</dt><dd>{data.project}</dd></>}
            </dl>
            {definition?.description && <p className="type-description">{definition.description}</p>}
          </> : <p><strong>{label(data.type)}</strong>{data.project && ' · ' + data.project}</p>}
          {data.queued && <LoadingStatus><LocalizedUiText id="ui.reprocessing-classification-and-keywords"/></LoadingStatus>}
          {data.catalogError && <p role="alert">{data.catalogError}</p>}
          {data.bibliography && (data.bibliography.title || data.bibliography.author || data.bibliography.publisher || data.bibliography.isbn || data.bibliography.candidates?.length) &&
            <dl className="file-information-fields">
              {data.bibliography.title && <><dt>{localeLabel(localizedUi("ui.book-title"),'Title')}</dt><dd>{data.bibliography.title}</dd></>}
              {!!data.bibliography.titleAliases?.length && <><dt>{localeLabel(localizedUi("ui.search-title"),'Search title aliases')}</dt><dd>{data.bibliography.titleAliases.join(' · ')}</dd></>}
              {data.bibliography.author && <><dt>{localeLabel(localizedUi("ui.author-2"),'Author')}</dt><dd>{data.bibliography.author}</dd></>}
              {data.bibliography.publisher && <><dt>{localeLabel(localizedUi("ui.publisher"),'Publisher')}</dt><dd>{data.bibliography.publisher}{data.bibliography.publisherSource && <> · <a href={data.bibliography.publisherSource.url} target="_blank" rel="noreferrer">{data.bibliography.publisherSource.provider}</a></>}</dd></>}
              {data.bibliography.relatedEdition && <><dt>{localeLabel(localizedUi("ui.related-edition-candidates"),'Related edition candidate')}</dt>
                <dd><a href={data.bibliography.relatedEdition.url} target="_blank" rel="noreferrer">{data.bibliography.relatedEdition.provider} · {data.bibliography.relatedEdition.isbn}</a></dd></>}
              {data.bibliography.external && <>
                <dt>{localeLabel(localizedUi("ui.bibliographic-source"),'Bibliographic source')}</dt><dd><a href={data.bibliography.external.url} target="_blank" rel="noreferrer">{data.bibliography.external.provider}</a></dd>
                {data.bibliography.external.kdc && <><dt>KDC</dt><dd>{data.bibliography.external.kdc}</dd></>}
                {!!data.bibliography.external.subjects.length && <><dt>{localeLabel(localizedUi("ui.external-subject-terms"),'External subjects')}</dt><dd>{data.bibliography.external.subjects.join(' · ')}</dd></>}
              </>}
              {!data.bibliography.isbn && !!data.bibliography.candidates?.length &&
                <><dt>{localeLabel(localizedUi("ui.isbn-verification-required"),'ISBN needs confirmation')}</dt><dd>{data.bibliography.candidates.join(' · ')}</dd></>}
              {data.bibliography.isbn && <><dt>ISBN</dt><dd>{data.bibliography.isbn}{' '}
                {data.bibliography.isbnSource==='epubMetadata' && <small>{localeLabel(localizedUi("ui.epub-file-information"),'EPUB file metadata')}</small>}
                {data.bibliography.evidence && <a href={data.bibliography.evidence.previewUrl} target="_blank" rel="noreferrer">{localeLabel(localizedUi("ui.original-evidence"),'Source passage')}</a>}
              </dd></>}
            </dl>}
          <div className="catalog-keywords">
            <strong>{localeLabel(localizedUi("ui.key-terms"),'Keywords')}</strong>
            {data.keywords?.length
              ? <ul>{data.keywords.map(keyword=><li key={keyword}>{keyword}</li>)}</ul>
              : <p>{localeLabel(localizedUi("ui.no-extracted-keywords"),'No keywords extracted.')}</p>}
          </div>
          {canClassify && !data.canReprocess && <p><LocalizedUiText id="ui.no-text-available-for-reprocessing"/></p>}
          {canClassify && data.catalogError && data.canReprocess && <button type="button" disabled={reprocessing} onClick={async ()=>{
            setReprocessing(true);
            setError('');
            try {
              await post('admin/catalog/reprocess',{fileIds:[fileId]});
              setData(await api(path));
            } catch (error) { setError((error as Error).message); }
            finally { setReprocessing(false); }
          }}><LocalizedUiText id="ui.retry-document-classification"/></button>}
          {data.topics.length > 0 && <p>{localeLabel(localizedUi("ui.topics"),'Topics')} {data.topics.join(' · ')}</p>}
          {canClassify && data.topicModelOutcome==='unavailable' &&
            <p role="status">{localeLabel(localizedUi("ui.could-not-complete-the-topic-model"),'Topic model request was unavailable. Showing the rule-based result.')}</p>}
          {canClassify && data.topicModelOutcome==='no_evidence' &&
            <p role="status">{localeLabel(localizedUi("ui.the-model-found-no-topics-showing"),'The model found no supported topic. Showing the rule-based result.')}</p>}
          {!!data.topicEvidence?.length && <details>
            <summary>{localeLabel(localizedUi("ui.evidence-by-topic"),'Source evidence by topic')}</summary>
            {data.topicEvidence.map(topic=><section key={topic.label}>
              <h3>{topic.label}</h3>
              <ul>{topic.evidence.map((hit,index)=><li key={hit.previewUrl}>
                <p>{hit.text}</p>
                <a href={hit.previewUrl} target="_blank" rel="noopener noreferrer">
                  {localeLabel(localizedUi("ui.original-evidence"),'Source passage')} {index+1}
                </a>
              </li>)}</ul>
            </section>)}
          </details>}
          {compact && <h3>{localeLabel(localizedUi("ui.summary-and-representative-excerpts"),'Summary excerpt')}</h3>}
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
                    {compact ? localeLabel(localizedUi("ui.open-original-location"),'Open source location') : localizedUi("ui.evidence") + (index + 1) + localizedUi("ui.open-2")}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {data.ready
                ? localeLabel(localizedUi("ui.no-representative-excerpts-to-display"),'No representative excerpt.')
                : localeLabel(localizedUi("ui.representative-excerpts-are-not-ready-yet"),'The excerpt is not available yet.')}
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
              <label><LocalizedUiText id="ui.assign-document-type"/>{' '}
                <Dropdown className="form-select" value={type} onChange={(e) => setType(e.target.value)}>
                  <option value=""><LocalizedUiText id="ui.use-automatic-classification"/></option>
                  <CatalogOptions assigning current={type} />
                </Dropdown>
              </label>
              <label><LocalizedUiText id="ui.project"/>{' '}
                <input
                  maxLength={80}
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                />
              </label>
              <button disabled={busy}><LocalizedUiText id="ui.save-classification"/></button>
            </form>
          )}
          {notice && <p role="status"><UiMessage text={notice}/></p>}
        </>
      )}
    </section>
  );
}
