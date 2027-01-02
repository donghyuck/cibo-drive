import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ContentEdges } from './content-edges';
import { LoadingStatus } from '../workspace/loading-status';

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
  const {t:localizedUi}=useUiLocale();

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
        <span><LocalizedUiText id="ui.could-not-load-slide-formatting"/></span>
        <button onClick={showText}><LocalizedUiText id="ui.view-text-and-sources"/></button>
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
          <div className="docx-tools" role="group" aria-label={localizedUi("ui.slide-navigation")}>
            <button aria-label={localizedUi("ui.previous-slide")} disabled={first} onClick={() => turn(-1)}>
              ‹
            </button>
            <output aria-live="polite">
              {page.index + 1} / {page.total}
            </output>
            <button aria-label={localizedUi("ui.next-slide")} disabled={last} onClick={() => turn(1)}>
              ›
            </button>
          </div>,
          controlsTarget,
        )}
      {page && page.total > 1 && <ContentEdges first={first} last={last} turn={turn} />}
      <iframe
        className="pptx-frame"
        title={localizedUi("ui.pptx-slides")}
        sandbox="allow-scripts"
        src="/pptx-reader/reader.html"
        style={{ visibility: page ? 'visible' : 'hidden' }}
        onLoad={(event) => start(event.currentTarget)}
      />
      {!page && <LoadingStatus preview><LocalizedUiText id="ui.loading-slides"/></LoadingStatus>}
    </>
  );
}
