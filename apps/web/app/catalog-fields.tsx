import { LoadingStatus } from './loading-status';
import { useEffect, useState } from 'react';
import { api, post } from './drive-api';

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
export type CatalogType = keyof typeof catalogLabels;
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
export function CatalogOptions() {
  return (
    <>
      {Object.entries(catalogLabels).map(([code, label]) => (
        <option key={code} value={code}>
          {label}
        </option>
      ))}
    </>
  );
}
type Catalog = {
  name: string;
  type: CatalogType;
  manualType: CatalogType | null;
  project: string | null;
  ready: boolean;
  topics: string[];
  extracts: { text: string; previewUrl: string; unit: string; start: number }[];
};
export function DocumentCatalog({
  fileId,
  canClassify,
  onSaved,
}: {
  fileId: string;
  canClassify: boolean;
  onSaved: () => void;
}) {
  const [data, setData] = useState<Catalog>();
  const [type, setType] = useState('');
  const [project, setProject] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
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

  return (
    <section className="catalog-panel" aria-label="자료 분류와 요약">
      {loading && <LoadingStatus>자료 정보를 불러오는 중…</LoadingStatus>}
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <p>
            <strong>{catalogLabels[data.type]}</strong>
            {data.project && ' · ' + data.project}
          </p>
          {data.topics.length > 0 && <p>주제 {data.topics.join(' · ')}</p>}
          {data.extracts.length > 0 ? (
            <ul>
              {data.extracts.map((hit, index) => (
                <li key={index}>
                  <p>{hit.text}</p>
                  <a
                    href={hit.previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    근거 {index + 1} 열기
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {data.ready
                ? '표시할 대표 발췌가 없습니다.'
                : '아직 대표 발췌를 준비하지 못했습니다.'}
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
                    onSaved();
                  })
                  .catch((e) => setError(e.message))
                  .finally(() => setBusy(false));
              }}
            >
              <label>
                자료 유형 지정{' '}
                <select className="form-select" value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="">자동 분류 사용</option>
                  <CatalogOptions />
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
