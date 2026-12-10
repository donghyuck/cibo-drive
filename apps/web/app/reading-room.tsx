import {ContentSkeleton} from './content-skeleton';
import { DocumentSources } from './document-sources';
import type { EvidenceHit } from './evidence-search';
import { useCallback, useEffect, useState } from 'react';
import { api } from './drive-api';
import { MarkdownReader } from './markdown-reader';
import { EpubReader } from './epub-reader';
import type { Citation } from './cited-text';
import dynamic from 'next/dynamic';

const PdfReader = dynamic(
  () => import('./pdf-reader').then((mod) => mod.PdfReader),
  { ssr: false },
);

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
  const [originalError,setOriginalError]=useState('');
  const originalFailed=useCallback((message:string)=>setOriginalError(message),[]);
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
        const replaced =
          (params.has('revision') || params.has('segment')) &&
          revision !== data.revision;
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
  if (!file) return <ContentSkeleton layout="document" label="문서를 여는 중…"/>;
  const path = '/api/files/' + file.id;
  const previewUrl = path + (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true' ? '/preview.md' : '/preview');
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
      {originalError ? <>
        <div className="original-load-error" role="alert">
          <span>{originalError} 본문·출처에서 근거를 확인할 수 있습니다.</span>
          <button type="button" onClick={()=>setOriginalError('')}>원문 다시 열기</button>
        </div>
        <DocumentSources fileId={file.id} writable={false}
          source={file.source ? {...file.source, name:file.name, fileId:file.id, path:[], end:file.source.start} as EvidenceHit : undefined}
          openPage={()=>setOriginalError('')}/>
      </> : epub ? (
        <EpubReader
          fileId={file.id}
          initialSource={file.source}
          writable={false}
          readingAccount={accountId}
        />
      ) : file.name.toLowerCase().endsWith('.pdf') ? (
        <PdfReader
          key={file.id}
          url={previewUrl} onOpenError={originalFailed}
          source={file.source}
          bookmark={`cibo.pdf.${accountId}.${file.id}.${file.revision}`}
        />
      ) : file.name.toLowerCase().endsWith('.md') ? (
        <MarkdownReader
          url={previewUrl} onOpenError={originalFailed}
          source={file.source}
          bookmark={`cibo.md.${accountId}.${file.id}.${file.revision}`}
        />
      ) : (
        <p role="alert">독서 뷰어는 PDF, EPUB, Markdown을 지원합니다.</p>
      )}
    </section>
  );
}
