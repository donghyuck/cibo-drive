import type { Segment } from './passages.js';

// Coordinates in previewUrl are opaque. Only the extractor knows where
// the passage occurs: empty pages, split pages and hidden slides break offsets.
type Location = Pick<Segment, 'unit' | 'start' | 'end' | 'sheet' | 'cells'>;
export function citationLocation(name: string, s: Location) {
  if (s.sheet && s.cells?.length) {
    const from = s.cells[0].address,
      to = s.cells[s.cells.length - 1].address;
    return s.sheet + '!' + from + (from === to ? '' : ':' + to);
  }
  if (!Number.isInteger(s.start) || s.start < 1) return '원문';
  const range = s.end > s.start ? s.start + '–' + s.end : String(s.start);
  switch (s.unit) {
    case 'page':
      return /\.pptx$/i.test(name) ? '슬라이드 ' + range : range + '쪽';
    case 'chapter':
      return '전자책 구간 ' + range;
    case 'paragraph':
      return '문단 ' + range;
    case 'line':
      return '줄 ' + range;
    default:
      return '원문';
  }
}
export function citeAt(location: string, url: string) {
  const label = location.replace(/[\r\n]/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `[${label}](${url})`;
}
