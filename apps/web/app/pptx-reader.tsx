import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ContentEdges } from './content-edges';
import { ContentSkeleton } from './content-skeleton';

type Page = { index: number; total: number };

export function PptxReader({
  blob,
  initialPage,
  controlsTarget,
  close,
  showText,
}: {
  blob: Blob;
  initialPage?: number;
  controlsTarget: HTMLElement | null;
  close: () => void;
  showText: () => void;
}) {
  const port = useRef<MessagePort | null>(null);
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const onClose = useRef(close);
  useEffect(() => {
    onClose.current = close;
  }, [close]);
  useEffect(() => () => port.current?.close(), []);
  useEffect(() => {
    if (page || failed) return;
    const timer = setTimeout(() => setFailed(true), 30000);
    return () => clearTimeout(timer);
  }, [page, failed]);

  function start(frame: HTMLIFrameElement) {
    if (!frame.contentWindow) return;
    port.current?.close();
    const channel = new MessageChannel();
    port.current = channel.port1;
    channel.port1.onmessage = ({ data }) => {
      if (data.type === 'page') setPage(data);
      if (data.type === 'escape') onClose.current();
      if (data.type === 'error') setFailed(true);
    };
    frame.contentWindow.postMessage({ type: 'pptx', blob, page: initialPage }, '*', [
      channel.port2,
    ]);
  }

  if (failed)
    return (
      <div className="original-load-error" role="alert">
        <span>슬라이드 서식을 불러올 수 없습니다.</span>
        <button onClick={showText}>본문·출처 보기</button>
      </div>
    );
  const first = !page || page.index === 0;
  const last = !page || page.index === page.total - 1;
  const turn = (delta: number) => port.current?.postMessage(delta);
  return (
    <>
      {controlsTarget &&
        page &&
        createPortal(
          <div className="docx-tools" role="group" aria-label="슬라이드 이동">
            <button aria-label="이전 슬라이드" disabled={first} onClick={() => turn(-1)}>
              ‹
            </button>
            <output aria-live="polite">
              {page.index + 1} / {page.total}
            </output>
            <button aria-label="다음 슬라이드" disabled={last} onClick={() => turn(1)}>
              ›
            </button>
          </div>,
          controlsTarget,
        )}
      {page && page.total > 1 && <ContentEdges first={first} last={last} turn={turn} />}
      <iframe
        className="pptx-frame"
        title="PPTX 슬라이드"
        sandbox="allow-scripts"
        src="/pptx-reader/reader.html"
        style={{ visibility: page ? 'visible' : 'hidden' }}
        onLoad={(event) => start(event.currentTarget)}
      />
      {!page && <ContentSkeleton layout="article" label="슬라이드를 불러오는 중…" />}
    </>
  );
}
