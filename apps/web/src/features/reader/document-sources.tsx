import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { useEffect, useState } from 'react';
import type { DriveLanguage } from '../../shared/i18n/drive-language';
import { CitedText, type Citation } from '../workspace/cited-text';
import { api, post } from '../../shared/api/drive-api';

export type Section = {
  unit: 'page' | 'paragraph' | 'line' | 'chapter';
  start: number;
  end: number;
  text: string;
  sheet?:string;
  cells?:Array<{address:string;offset:number;length:number}>;
  chapterTitle?: string;
  titleSource?: string;
  tocPath?: string[];
};
type TextPage = {
  status: 'processing' | 'failed' | 'empty' | 'ready' | 'unindexed';
  reason: string | null;
  segments: Section[];
  total: number;
  offset: number;
  nextOffset: number | null;
};
export function sourceLocation(s: Section, language: DriveLanguage = 'ko') {
  const n = s.start === s.end ? String(s.start) : s.start + '–' + s.end;
  if(s.sheet&&s.cells?.length)return s.sheet+'!'+s.cells[0].address+(s.cells.length>1?':'+s.cells.at(-1)!.address:'');
  if (s.unit === 'chapter') {
    const title = s.tocPath?.join(' › ') || (s.titleSource === 'heading' ? s.chapterTitle : '');
    const section = (language === 'ko' ? '구간 ' : 'Section ') + n;
    return title ? title + ' · ' + section : section;
  }
  return language === 'ko' ? n + {page:'페이지',paragraph:'문단',line:'줄'}[s.unit]
    : {page:'Page ',paragraph:'Paragraph ',line:'Line '}[s.unit] + n;
}
export function DocumentSources({
  fileId,
  writable,
  slides = false,
  openPage,
  source,
}: {
  fileId: string;
  writable: boolean;
  source?: Citation;
  slides?: boolean;
  openPage: (n: number) => void;
}) {
  const {t:localizedUi,label}=useUiLocale();

  const [offset, setOffset] = useState(source?.segment ?? 0),
    [result, setResult] = useState<TextPage | null>(null),
    [error, setError] = useState(''),
    [revision, setRevision] = useState(0);
  const path = `files/${encodeURIComponent(fileId)}/text`;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setResult(null);
    setError('');
    async function read() {
      try {
        const data: TextPage = await api(path + '?offset=' + offset, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setResult(data);
        if (data.status === 'processing') timer = setTimeout(read, 1500);
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [offset, revision, path]);
  async function retry() {
    try {
      await post(path + '/retry', {});
      setRevision((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (error) return <p role="alert"><UiMessage text={error}/></p>;
  if (!result || result.status === 'processing')
    return (
      <p role="status">
        {result ? localizedUi("ui.extracting-text") : localizedUi("ui.loading-extraction-results")}
      </p>
    );
  if (result.status === 'unindexed')
    return <p role="status">{label('엑셀 본문 색인이 없습니다. 관리자에게 이 파일의 재처리를 요청하세요.', 'This workbook is not indexed. Ask an administrator to reprocess this file.')}</p>;
  if (result.status === 'empty')
    return (
      <p><LocalizedUiText id="ui.no-extractable-text-check-the-original"/></p>
    );
  if (result.status === 'failed')
    return (
      <div>
        <p role="alert">{result.reason ?? localizedUi("ui.text-extraction-failed")}</p>
        {writable && (
          <button onClick={() => void retry()}><LocalizedUiText id="ui.retry-extraction"/></button>
        )}
      </div>
    );
  return (
    <section className="source-sections" aria-label={localizedUi("ui.text-by-source")}>
      {result.segments.map((s, i) => (
        <article key={offset + i}>
          {slides ? <strong><LocalizedUiText id="ui.slide"/> {s.start}</strong> : s.unit === 'page' ? (
            <button
              onClick={() => openPage(s.start)}
              aria-label={sourceLocation(s) + localizedUi("ui.view-original")}
            >
              {sourceLocation(s)} ↗
            </button>
          ) : (
            <strong>{s.sheet&&source?.segment===offset+i&&s.cells?.find(c=>c.offset===source.offset&&c.length===Array.from(source.text).length)
              ? s.sheet+'!'+s.cells.find(c=>c.offset===source.offset)!.address : sourceLocation(s)}</strong>
          )}
          <pre>
            <CitedText text={s.text} segment={offset + i} source={source} />
          </pre>
        </article>
      ))}
      {result.total > 10 && (
        <footer>
          <button
            disabled={!offset}
            onClick={() => setOffset(Math.max(0, offset - 10))}
          ><LocalizedUiText id="ui.previous-section"/></button>
          <span>
            {offset + 1}–{offset + result.segments.length} / {result.total}
          </span>
          <button
            disabled={result.nextOffset === null}
            onClick={() => setOffset(result.nextOffset!)}
          ><LocalizedUiText id="ui.next-section"/></button>
        </footer>
      )}
    </section>
  );
}
