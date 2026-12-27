import {citeAt} from './citation-location.js';
import type { Segment } from './passages.js';

type Position = { offset: number; length: number };
export type CellSpan = Position & { address: string };
export type TableSpan = Position & { table: number; row: number; col: number };

// Coordinates refer to the full extracted segment, including leading whitespace.
export function spansIn<T extends Position>(
  spans: T[] | undefined,
  start: number,
  end: number,
) {
  return spans?.flatMap((span) => {
    const lo = Math.max(start, span.offset),
      hi = Math.min(end, span.offset + span.length);
    return hi > lo ? [{ ...span, offset: lo, length: hi - lo }] : [];
  });
}

export function officeDetails(
  source: Pick<Segment, 'sheet' | 'text' | 'cells' | 'tableCells'>,
  offset: number,
  link: (offset: number, length: number) => string,
) {
  if (!source.tableCells?.length && !source.cells?.length) return {};
  const chars = Array.from(source.text);
  const value = (s: Position) =>
    chars.slice(s.offset - offset, s.offset - offset + s.length).join('');
  if (source.sheet && source.cells?.length) {
    const sheet=source.sheet;
    const cellCitations = source.cells.map((c) => ({
      address: c.address,
      markdown:citeAt(sheet+'!'+c.address,link(c.offset,c.length)),
      offset: c.offset,
      length: c.length,
      previewUrl: link(c.offset, c.length),
    }));
    return {
      sourceLabel:
        source.sheet +
        '!' +
        cellCitations[0].address +
        (cellCitations.length > 1 ? ':' + cellCitations.at(-1)!.address : ''),
      cellCitations,
    };
  }
  if (source.tableCells?.length) {
    const rows = new Map<string, string[]>();
    for (const cell of source.tableCells) {
      const key = cell.table + ':' + cell.row;
      const columns = rows.get(key) ?? [];
      columns[cell.col - 1] = [columns[cell.col - 1], value(cell)]
        .filter(Boolean)
        .join(' ');
      rows.set(key, columns);
    }
    return { tableRows: [...rows].map(([key, columns]) => ({ key, columns })) };
  }
  return {};
}

export function officeIntent(question: string, format?: 'xlsx' | 'pptx') {
  const excel =
    format === 'xlsx' ||
    (!format && /엑셀|xlsx|스프레드시트|spreadsheet/iu.test(question));
  const first =
    excel && /첫\s*(번째|행|항목|기능|데이터)|first\b/iu.test(question);
  const slides =
    format === 'pptx' ||
    (!format &&
      !excel &&
      /pptx|슬라이드|발표|제안|일정|마일스톤|장애|가용성|sla\b|milestone/iu.test(
        question,
      ));
  return { format: format ?? (first ? 'xlsx' : undefined), first, slides };
}
