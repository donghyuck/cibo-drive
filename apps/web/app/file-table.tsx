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
import { catalogLabels } from './catalog-fields';
import type { Folder } from './file-browser';

type Entry = Folder['entries'][number];
const columns = [
  { key: 'name', label: '이름', width: 290, min: 150 },
  { key: 'format', label: '형식', width: 74, min: 62 },
  { key: 'category', label: '자료 유형', width: 144, min: 94 },
  { key: 'project', label: '프로젝트', width: 132, min: 90 },
  { key: 'size', label: '크기', width: 82, min: 68 },
  { key: 'date', label: '등록일', width: 116, min: 82 },
] as const;
export type FileSortKey = (typeof columns)[number]['key'];
const widthKey = 'cibo-file-table-widths-v1';
const maxWidth = 720;
const actionsWidth = 100;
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
  sort,
  rowProps,
  open,
  actions,
}: {
  rows: Entry[];
  sortKey: FileSortKey;
  descending: boolean;
  writable: boolean;
  sort: (key: FileSortKey) => void;
  rowProps: (item: Entry) => HTMLAttributes<HTMLElement>;
  open: (item: Entry, body: ReactNode) => ReactNode;
  actions: (item: Entry) => ReactNode;
}) {
  const [widths, setWidths] = useState<Partial<Record<FileSortKey, number>>>(
    {},
  );
  const resize = useRef<{ start: number; width: number } | null>(null);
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
  function saveWidth(key: FileSortKey, width: number, min: number) {
    const next = { ...widths, [key]: bounded(width, min) };
    setWidths(next);
    try {
      localStorage.setItem(widthKey, JSON.stringify(next));
    } catch {}
  }
  const minWidth = columns.reduce(
    (sum, column) => sum + (widths[column.key] ?? column.width),
    writable ? actionsWidth : 0,
  );
  return (
    <div
      className="file-table-scroll"
      tabIndex={0}
      role="region"
      aria-label="파일 목록 스크롤"
    >
      <table className="file-table" aria-label="파일 목록" style={{ minWidth }}>
        <colgroup>
          {columns.map((column) => (
            <col
              key={column.key}
              style={{ width: widths[column.key] ?? column.width }}
            />
          ))}
          {writable && <col style={{ width: actionsWidth }} />}
        </colgroup>
        <thead>
          <tr>
            {columns.map(({ key, label, min, width: defaultWidth }) => {
              const width = widths[key] ?? defaultWidth;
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
                    aria-valuemax={maxWidth}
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
                      );
                      resize.current = null;
                    }}
                    onLostPointerCapture={() => {
                      resize.current = null;
                    }}
                    onDoubleClick={() => saveWidth(key, defaultWidth, min)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== 'ArrowLeft' &&
                        event.key !== 'ArrowRight'
                      )
                        return;
                      event.preventDefault();
                      saveWidth(
                        key,
                        width + (event.key === 'ArrowLeft' ? -16 : 16),
                        min,
                      );
                    }}
                  />
                </th>
              );
            })}
            {writable && <th scope="col">관리</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const category = item.folder
              ? '—'
              : catalogLabels[item.document_type ?? 'unclassified'];
            return (
              <tr key={item.id} {...rowProps(item)}>
                <td>
                  {open(
                    item,
                    <span
                      className="file-table-name"
                      data-folder={item.folder || undefined}
                    >
                      {item.folder ? <FolderIcon /> : <FileText />}
                      <span title={item.name}>{item.name}</span>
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
                <td>{fileType(item)}</td>
                <td title={category}>{category}</td>
                <td title={item.project ?? undefined}>{item.project ?? '—'}</td>
                <td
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
                {writable && <td>{actions(item)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
