import { LoadingImage } from './loading-image';
import {
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  FileText,
  Folder as FolderIcon,
} from 'lucide-react';
import { FileKeywords, useCatalogLabel } from './catalog-fields';
import type { Folder } from './file-browser';

type Entry = Folder['entries'][number];
const columns = [
  { key: 'name', label: '이름', width: 290, min: 150 },
  { key: 'format', label: '형식', width: 74, min: 62 },
  { key: 'category', label: '자료 유형', width: 144, min: 80 },
  { key: 'project', label: '프로젝트', width: 132, min: 78 },
  { key: 'size', label: '크기', width: 82, min: 68 },
  { key: 'date', label: '등록일', width: 116, min: 82 },
] as const;
export type FileSortKey = (typeof columns)[number]['key'];
const widthKey = 'cibo-file-table-widths-v1';
const compactColumns = columns.filter(({ key }) =>
  key === 'name' || key === 'size' || key === 'date',
);
const fullTableWidth = columns.reduce((total, column) => total + column.width, 0);
const maxWidth = 720;
const editorActionsWidth = 112;
const readerActionsWidth = 40;
const bounded = (width: number, min: number) =>
  Math.max(min, Math.min(maxWidth, Math.round(width)));

export function fileSize(bytes: number | null) {
  if (bytes == null) return '—';
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1024 ** 2
    ? (bytes / 1024).toLocaleString('ko-KR', { maximumFractionDigits: 1 }) +
        ' KiB'
    : (bytes / 1024 ** 2).toLocaleString('ko-KR', {
        maximumFractionDigits: 2,
      }) + ' MiB';
}

export function fileType(entry: Entry) {
  if (entry.folder) return '폴더';
  return entry.name.split('.').pop()?.toUpperCase() || '파일';
}

export function FileTable({
  rows,
  sortKey,
  descending,
  writable,
  selection, team=false, selectAll,
  sort,
  rowProps,
  open,
  actions,
}: {
  rows: Entry[];
  sortKey: FileSortKey;
  descending: boolean;
  writable: boolean;
  team?:boolean; selectAll?:ReactNode;
  selection?: (item: Entry) => ReactNode;
  sort: (key: FileSortKey) => void;
  rowProps: (item: Entry) => HTMLAttributes<HTMLElement>;
  open: (item: Entry, body: ReactNode) => ReactNode;
  actions: (item: Entry) => ReactNode;
}) {
  const catalogLabel = useCatalogLabel();
  const actionsWidth = (writable ? editorActionsWidth : readerActionsWidth);
  const selectionWidth = selection ? 36 : 0;
  const [widths, setWidths] = useState<Partial<Record<FileSortKey, number>>>(
    {},
  );
  const resize = useRef<{ start: number; width: number } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  useEffect(() => {
    const region = scroll.current!;
    const measure = () => setAvailable(region.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(widthKey) ?? '{}');
      const valid: Partial<Record<FileSortKey, number>> = {};
      for (const column of columns) {
        if (Number.isFinite(saved?.[column.key]))
          valid[column.key] = bounded(saved[column.key], column.min);
      }
      setWidths(valid);
    } catch {}
  }, []);
  function saveWidth(
    key: FileSortKey,
    width: number,
    min: number,
    max: number,
  ) {
    const next = { ...widths, [key]: Math.min(max, bounded(width, min)) };
    setWidths(next);
    try {
      localStorage.setItem(widthKey, JSON.stringify(next));
    } catch {}
  }
  const compact = available > 0 &&
    available < fullTableWidth + actionsWidth + selectionWidth;
  const visibleColumns: readonly (typeof columns)[number][] =
    compact ? compactColumns : team ? columns.filter(c=>c.key!=='category' && c.key!=='project') : columns;
  const minimum = visibleColumns.reduce(
    (sum, column) => sum + column.min,
    actionsWidth + selectionWidth,
  );
  const preferred = visibleColumns.map((column) => widths[column.key] ?? column.width);
  const capacity = Math.max(
    minimum,
    available ||
      preferred.reduce(
        (sum, width) => sum + width,
        actionsWidth + selectionWidth,
      ),
  );
  const rightSlack = visibleColumns
    .slice(1)
    .reduce((sum, column, index) => sum + preferred[index + 1] - column.min, 0);
  const title = Math.min(preferred[0], capacity - minimum + columns[0].min);
  const availableSlack = capacity - minimum - (title - columns[0].min);
  const rightScale =
    rightSlack > 0 ? Math.min(1, availableSlack / rightSlack) : 1;
  const rendered = visibleColumns.map((column, index) =>
    index === 0
      ? title
      : column.min + Math.floor((preferred[index] - column.min) * rightScale),
  );
  return (
    <div
      ref={scroll}
      className="file-table-scroll"
      tabIndex={0}
      role="region"
      aria-label="파일 목록 스크롤"
    >
      <table
        className="file-table"
        data-layout={compact ? 'compact' : 'full'}
        aria-label="파일 목록"
        style={{ minWidth: minimum }}
      >
        <colgroup>
          {selection && <col style={{width:selectionWidth}} />}
          {visibleColumns.map((column, index) => (
            <col key={column.key} style={{ width: rendered[index] }} />
          ))}
          <col style={{ width: actionsWidth }} />
        </colgroup>
        <thead>
          <tr>
            {selection && <th className="catalog-selection-cell" scope="col" aria-label="선택">{selectAll}</th>}
            {visibleColumns.map(({ key, label, min, width: defaultWidth }, index) => {
              const width = rendered[index];
              const maximum = Math.min(maxWidth, capacity - minimum + min);
              return (
                <th
                  key={key}
                  scope="col"
                  aria-sort={
                    sortKey === key
                      ? descending
                        ? 'descending'
                        : 'ascending'
                      : undefined
                  }
                >
                  <button
                    type="button"
                    className="file-table-sort"
                    aria-label={label + ' 정렬'}
                    onClick={() => sort(key)}
                  >
                    {label}{' '}
                    {sortKey !== key ? (
                      <ArrowUpDown />
                    ) : descending ? (
                      <ArrowDown />
                    ) : (
                      <ArrowUp />
                    )}
                  </button>
                  <span
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label={label + ' 열 너비'}
                    aria-valuemin={min}
                    aria-valuemax={maximum}
                    aria-valuenow={width}
                    className="file-table-resize"
                    title="끌거나 방향키로 열 너비 조절"
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      resize.current = { start: event.clientX, width };
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerUp={(event) => {
                      if (!resize.current) return;
                      saveWidth(
                        key,
                        resize.current.width +
                          event.clientX -
                          resize.current.start,
                        min,
                        maximum,
                      );
                      resize.current = null;
                    }}
                    onLostPointerCapture={() => {
                      resize.current = null;
                    }}
                    onDoubleClick={() =>
                      saveWidth(key, defaultWidth, min, maximum)
                    }
                    onKeyDown={(event) => {
                      const sizes: Partial<Record<string, number>> = {
                        ArrowLeft: width - 16,
                        ArrowRight: width + 16,
                        Home: min,
                        End: maximum,
                      };
                      const target = sizes[event.key];
                      if (target === undefined) return;
                      event.preventDefault();
                      saveWidth(key, target, min, maximum);
                    }}
                  />
                </th>
              );
            })}
            <th scope="col">{writable ? '관리' : '정보'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const category = item.folder
              ? '—'
              : catalogLabel(item.document_type);
            const detail = [fileType(item), item.folder ? null : category, item.project]
              .filter(Boolean)
              .join(' · ');
            return (
              <tr key={item.id} {...rowProps(item)}>
                {selection && <td className="catalog-selection-cell">{selection(item)}</td>}
                <td className="file-table-entry">
                  {open(
                    item,
                    <span
                      className="file-table-name"
                      data-folder={item.folder || undefined}
                    >
                      <span className="file-table-thumb" aria-hidden="true">
                        {item.folder ? <FolderIcon /> : <FileText />}
                        {!item.folder && item.thumbnail?.image && (
                          <LoadingImage
                            alt=""
                            draggable={false}
                            loading="lazy"
                            decoding="async"
                            src={'/api/files/' + item.id + '/thumbnail'}
                            onError={(event) => {
                              event.currentTarget.hidden = true;
                            }}
                          />
                        )}
                      </span>
                      <span className="file-table-label">
                        <span className="file-table-title" title={item.name}>
                          {item.name}
                        </span>
                        {compact && (
                          <span className="file-table-detail" title={detail}>
                            {detail}
                          </span>
                        )}
                        {!!item.location?.length && <small className="search-entry-location">{item.location.join(' / ')}</small>}
                        {!item.folder && <FileKeywords keywords={item.keywords} />}
                      </span>
                      {item.folder && item.file_count !== undefined && (
                        <small
                          title={'하위 포함 파일 ' + item.file_count + '개'}
                        >
                          {item.file_count}개
                        </small>
                      )}
                    </span>,
                  )}
                </td>
                {!compact && (
                  <>
                    <td>{fileType(item)}</td>
                    {!team && <><td title={category}>{category}</td>
                    <td title={item.project ?? undefined}>{item.project ?? '—'}</td></>}
                  </>
                )}
                <td
                  className="file-table-size"
                  title={
                    item.size == null
                      ? undefined
                      : item.size.toLocaleString('ko-KR') + ' 바이트'
                  }
                >
                  {fileSize(item.size)}
                </td>
                <td>
                  {item.registered_at ? (
                    <time
                      dateTime={item.registered_at}
                      title={new Date(item.registered_at).toLocaleString(
                        'ko-KR',
                      )}
                    >
                      {new Date(item.registered_at).toLocaleDateString('ko-KR')}
                    </time>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="file-table-actions">{actions(item)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
