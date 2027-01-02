export const fold = (text: string) =>
  text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

export function uniqueQuoteRange(
  nodes: Iterable<Node>,
  quote: string,
): Range | null {
  const query = fold(quote);
  if (!query) return null;
  let combined = '';
  const points: { node: Node; start: number; end: number }[] = [];
  const graphemes = new Intl.Segmenter();
  for (const node of nodes) {
    let offset = 0;
    for (const { segment: char } of graphemes.segment(node.textContent ?? '')) {
      const value = fold(char);
      for (let i = 0; i < value.length; i++)
        points.push({ node, start: offset, end: offset + char.length });
      combined += value;
      offset += char.length;
    }
  }
  const at = combined.indexOf(query);
  if (at < 0 || combined.indexOf(query, at + 1) >= 0) return null;
  const start = points[at],
    end = points[at + query.length - 1];
  const range = document.createRange();
  range.setStart(start.node, start.start);
  range.setEnd(end.node, end.end);
  return range;
}
