// CSS fragments are laid out left to right. Their coordinates stay relative to
// the flow even when the visible spread is translated to a later page.
export function leafAt(left: number, flow: HTMLElement, stride: number) {
  return Math.max(
    0,
    Math.floor((left - flow.getBoundingClientRect().left + 1) / stride),
  );
}

export function firstTextOnLeaf(
  flow: HTMLElement,
  leaf: number,
  stride: number,
) {
  if (!leaf) return null;
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!length) continue;
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    if (
      !rects.length ||
      leafAt(rects[rects.length - 1].left, flow, stride) < leaf
    )
      continue;
    let lo = 0,
      hi = length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      if (leafAt(range.getBoundingClientRect().left, flow, stride) < leaf)
        lo = mid + 1;
      else hi = mid;
    }
    range.setStart(node, lo);
    range.setEnd(node, lo + 1);
    return range;
  }
  return null;
}
