import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import {ContentSkeleton} from '../../shared/ui/content-skeleton';
import { DocumentSources } from './document-sources';
import type { EvidenceHit } from '../search/evidence-search';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../shared/api/drive-api';
import { MarkdownReader } from './markdown-reader';
import { EpubReader } from './epub-reader';
import type { Citation } from '../workspace/cited-text';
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
  const {t:localizedUi}=useUiLocale();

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
  if (error) return <p role="alert"><UiMessage text={error}/></p>;
  if (!file) return <ContentSkeleton layout="document" label={localizedUi("ui.opening-document")}/>;
  const path = '/api/files/' + file.id;
  const previewUrl = path + (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true' ? '/preview.md' : '/preview');
  const epub = file.name.toLowerCase().endsWith('.epub');
  return (
    <section className="reading-room" aria-label={localizedUi("ui.reading-viewer")}>
      <header className="reading-header">
        <h1>{file.name}</h1>
        <a href={path} download><LocalizedUiText id="ui.download"/></a>
      </header>
      {file.replaced && (
        <p role="status"><LocalizedUiText id="ui.the-file-was-replaced-opening-its"/></p>
      )}
      {originalError ? <>
        <div className="original-load-error" role="alert">
          <span>{originalError} <LocalizedUiText id="ui.verify-evidence-in-text-and-sources"/></span>
          <button type="button" onClick={()=>setOriginalError('')}><LocalizedUiText id="ui.reopen-original"/></button>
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
        <p role="alert"><LocalizedUiText id="ui.the-reader-supports-pdf-epub-and"/></p>
      )}
    </section>
  );
}
