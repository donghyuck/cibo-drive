import { CatalogOptions } from './catalog-fields';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, Search, X } from 'lucide-react';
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

export function EvidenceSearch({
  close,
  open,
  initialDocumentType = '',
  initialProject = '',
}: {
  close: () => void;
  initialDocumentType?:string;
  initialProject?:string;
  open: (hit: EvidenceHit) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [question, setQuestion] = useState('');
  const [documentType,setDocumentType] = useState(initialDocumentType);
  const [project,setProject] = useState(initialProject);
  const [results, setResults] = useState<EvidenceHit[][] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => {
      request.current?.abort();
      node.close();
    };
  }, []);
  async function search(event: FormEvent) {
    event.preventDefault();
    if (!question.trim() || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setResults(null);
    setError('');
    try {
      const data = await api('search/passages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: question.trim(), documentType:documentType||undefined,project:project.trim()||undefined }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        const groups: number[][] =
          data.groups ?? data.results.map((_: EvidenceHit, i: number) => [i]);
        setResults(groups.map((group) => group.map((i) => data.results[i])));
      }
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="lookup evidence"
      aria-labelledby="evidence-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <div>
          <h2 id="evidence-title">질문으로 검색</h2>
          <p>문서 본문에서 관련 문단과 출처를 찾습니다.</p>
        </div>
        <button className="icon" aria-label="검색 닫기" onClick={close}>
          <X />
        </button>
      </header>
      <form onSubmit={search}>
        <div className="catalog-filters">
          <select aria-label="검색 자료 유형" value={documentType} onChange={e=>setDocumentType(e.target.value)}>
            <option value="">모든 자료 유형</option><CatalogOptions/>
          </select>
          <input aria-label="검색 프로젝트" placeholder="프로젝트 이름" value={project} maxLength={80} onChange={e=>setProject(e.target.value)}/>
        </div>
        <label htmlFor="drive-question">내 문서에 질문하기</label>
        <div className="evidence-input">
          <input
            id="drive-question"
            autoFocus
            maxLength={2000}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="문서에서 무엇을 찾고 싶으세요?"
          />
          <button className="primary" disabled={busy || !question.trim()}>
            <Search size={16} />
            검색
          </button>
        </div>
      </form>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">관련 문단을 찾고 있습니다…</p>}
      {results && (
        <>
          <p role="status">
            {results.length
              ? '관련 문단 ' +
                results.reduce((n, group) => n + group.length, 0) +
                '개'
              : '검색할 수 있는 문단이 없습니다.'}
          </p>
          <ul>
            {results.map((group) => (
              <li
                className="evidence-source-group"
                key={[group[0].fileId, group[0].segment, group[0].offset].join(
                  ':',
                )}
              >
                <strong>{group[0].name}</strong>
                <small>{group[0].path.slice(0, -1).join(' / ')}</small>
                {group.map((hit) => (
                  <button
                    key={[hit.fileId, hit.segment, hit.offset].join(':')}
                    className="evidence-hit"
                    onClick={() => open(hit)}
                    aria-label={
                      hit.name +
                      ' · ' +
                      sourceLocation(hit) +
                      ' · ' +
                      hit.text.slice(0, 60)
                    }
                  >
                    <span className="evidence-title-row">
                      {sourceLocation(hit)}
                      <ArrowUpRight size={16} aria-hidden="true" />
                    </span>
                    <span className="evidence-excerpt">{hit.text}</span>
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </>
      )}
    </dialog>
  );
}
