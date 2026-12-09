import {
  buildPresentation,
  parseZipLazyMedia,
  RECOMMENDED_ZIP_LIMITS,
  renderSlide,
} from '@aiden0z/pptx-renderer/browser';

window.addEventListener('message', async function openDeck(event) {
  if (event.source !== parent || event.data?.type !== 'pptx' || !event.ports[0]) return;
  window.removeEventListener('message', openDeck);
  const port = event.ports[0];
  const stage = document.querySelector('main');
  const fail = () => port.postMessage({ type: 'error' });
  try {
    const files = await parseZipLazyMedia(
      await event.data.blob.arrayBuffer(),
      RECOMMENDED_ZIP_LIMITS,
    );
    const deck = buildPresentation(files);
    const pages = deck.slides
      .map((slide, index) => ({ slide, number: index + 1 }))
      .filter((page) => !page.slide.hidden);
    if (!pages.length || !(deck.width > 0 && deck.height > 0)) return fail();
    let index = Math.max(
      0,
      pages.findIndex((page) => page.number === event.data.page),
    );
    let handle;
    function fit() {
      const scale = Math.min(innerWidth / deck.width, innerHeight / deck.height);
      stage.style.width = deck.width * scale + 'px';
      stage.style.height = deck.height * scale + 'px';
      handle.element.style.transformOrigin = 'top left';
      handle.element.style.transform = 'scale(' + scale + ')';
    }
    async function show(next) {
      if (next < 0 || next >= pages.length) return;
      index = next;
      handle?.dispose();
      const current = renderSlide(deck, pages[index].slide, {
        externalMedia: 'block',
        pdfjs: false,
        onNavigate: () => {},
      });
      handle = current;
      stage.replaceChildren(current.element);
      fit();
      await current.ready;
      if (handle === current)
        port.postMessage({ type: 'page', index, total: pages.length });
    }
    port.onmessage = ({ data }) => {
      if (data === 1 || data === -1) show(index + data).catch(fail);
    };
    window.addEventListener('resize', fit);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') port.postMessage({ type: 'escape' });
      if (['ArrowLeft', 'PageUp', 'ArrowRight', 'PageDown'].includes(e.key)) {
        e.preventDefault();
        show(index + (['ArrowLeft', 'PageUp'].includes(e.key) ? -1 : 1)).catch(fail);
      }
    });
    document.addEventListener('click', (e) => e.preventDefault(), true);
    await show(index);
  } catch {
    fail();
  }
});
