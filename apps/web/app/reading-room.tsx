import { useEffect, useState } from 'react';
import { api } from './drive-api';
import { EpubReader } from './epub-reader';
import { CitedText, type Citation } from './cited-text';

type Source = Citation & { start: number; unit: string; fullText: string };
type ReadingFile = {
  id: string;
  name: string;
  revision: number;
  source?: Source;
  replaced: boolean;
};

export function ReadingRoom({
  query,
  accountId,
}: {
  query: string;
  accountId: string;
}) {
  const [file, setFile] = useState<ReadingFile>();
  const [error, setError] = useState('');
  useEffect(() => {
    const params = new URLSearchParams(query);
    const id = params.get('file') ?? '';
    const values = ['segment', 'offset', 'length', 'revision'].map((k) =>
      Number(params.get(k) ?? 0),
    );
    if (
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
      !values.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      values[0] > 8192
    ) {
      setError('올바르지 않은 독서 링크입니다.');
      return;
    }
    const [segment, offset, length, revision] = values;
    const controller = new AbortController();
    void api('files/' + id + '/text?offset=' + segment, {
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        const replaced = params.has('revision') && revision !== data.revision;
        const part = data.segments[0];
        if (!replaced && params.has('segment') && !part)
          throw new Error(
            '출처 구간을 찾을 수 없습니다. 문서를 다시 검색하세요.',
          );
        setFile({
          id,
          name: data.name,
          revision: data.revision,
          replaced,
          source:
            !replaced && params.has('segment') && part
              ? {
                  start: part.start,
                  unit: part.unit,
                  segment,
                  offset,
                  text: Array.from(part.text as string)
                    .slice(offset, offset + length)
                    .join(''),
                  fullText: part.text,
                }
              : undefined,
        });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [query]);
  if (error) return <p role="alert">{error}</p>;
  if (!file) return <p role="status">문서를 여는 중…</p>;
  const path = '/api/files/' + file.id;
  const epub = file.name.toLowerCase().endsWith('.epub');
  return (
    <section className="reading-room" aria-label="독서 뷰어">
      <header className="reading-header">
        <h1>{file.name}</h1>
        <a href={path} download>
          다운로드
        </a>
      </header>
      {file.replaced && (
        <p role="status">파일이 교체되었습니다. 최신 원본을 엽니다.</p>
      )}
      {epub ? (
        <EpubReader
          fileId={file.id}
          initialSource={file.source}
          writable={false}
          readingAccount={accountId}
        />
      ) : file.name.toLowerCase().endsWith('.pdf') ? (
        <PdfReading path={path} file={file} accountId={accountId} />
      ) : (
        <p role="alert">독서 뷰어는 PDF와 EPUB을 지원합니다.</p>
      )}
    </section>
  );
}

function PdfReading({
  path,
  file,
  accountId,
}: {
  path: string;
  file: ReadingFile;
  accountId: string;
}) {
  const bookmark = `cibo.pdf.${accountId}.${file.id}.${file.revision}`;
  const [page, setPage] = useState(() => {
    if (file.source?.unit === 'page') return file.source.start;
    try {
      const saved = Number(localStorage.getItem(bookmark));
      if (Number.isSafeInteger(saved) && saved > 0 && saved <= 100000)
        return saved;
    } catch {}
    return 1;
  });
  const [target, setTarget] = useState(page);
  const [fitWidth, setFitWidth] = useState(true);
  const citation = file.source?.unit === 'page' ? file.source : undefined;
  const fragment = '#page=' + target + (fitWidth ? '&zoom=page-width' : '');
  return (
    <>
      <form
        className="pdf-reading-controls"
        onSubmit={(e) => {
          e.preventDefault();
          setTarget(page);
          try {
            localStorage.setItem(bookmark, String(page));
          } catch {}
        }}
      >
        <label>
          페이지{' '}
          <input
            type="number"
            min="1"
            max="100000"
            value={page}
            onChange={(e) => setPage(e.currentTarget.valueAsNumber || 1)}
          />
        </label>
        <button type="submit">이동</button>
        <button
          type="button"
          aria-pressed={fitWidth}
          onClick={() => setFitWidth((v) => !v)}
        >
          폭 맞춤
        </button>
        {citation?.text && (
          <details>
            <summary>인용 구절</summary>
            <p>
              <CitedText
                text={citation.fullText}
                source={citation}
                segment={citation.segment}
                scrollToMark={false}
              />
            </p>
          </details>
        )}
      </form>
      <object
        data={path + '/preview' + fragment}
        type="application/pdf"
        aria-label="PDF 원본"
      >
        <a href={path}>PDF 다운로드</a>
      </object>
    </>
  );
}
