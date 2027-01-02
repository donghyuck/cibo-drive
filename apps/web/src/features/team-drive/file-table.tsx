import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {formatStorageBytes} from '../workspace/storage-usage';
import {LabelMarks} from './drive-labels';
import {SvnMark,SvnOnlyLabel} from '../svn/svn-commit';
import { DriveFolderIcon } from '../workspace/drive-folder-icon';
import { DocumentArt } from '../reader/document-art';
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
} from 'lucide-react';
import { FileKeywords, useCatalogLabel } from '../workspace/catalog-fields';
import type { Folder } from './file-browser';

type Entry = Folder['entries'][number] & {svnLinked?:boolean};
const columns = [
  { key: 'name', label: '이름', width: 290, min: 150 },
  { key: 'format', label: '형식', width: 74, min: 62 },
  { key: 'category', label: '자료 유형', width: 144, min: 80 },
  { key: 'project', label: '프로젝트', width: 132, min: 78 },
  { key: 'size', label: '크기', width: 82, min: 68 },
  { key: 'date', label: '등록일', width: 116, min: 82 },
] as const;
export type FileSortKey = (typeof columns)[number]['key'];
const teamColumns = (['name','date','size','format'] as const).map(key=>columns.find(column=>column.key===key)!);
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
  return formatStorageBytes(bytes,bytes>=1_000_000?2:1);
}

export function fileType(entry: Entry) {
  if('mimeType' in entry){
    switch(entry.mimeType){
      case 'application/vnd.google-apps.shortcut': return '바로가기';
      case 'application/vnd.google-apps.document': return 'Docs';
      case 'application/vnd.google-apps.spreadsheet': return 'Sheets';
      case 'application/vnd.google-apps.presentation': return 'Slides';
    }
  }
  if (entry.folder) return '폴더';
  return entry.name.split('.').pop()?.toUpperCase() || '파일';
}

export function FileTable<Row extends Entry>({
  rows,
  sortKey,
  descending,
  writable,
  selection, team=false, selectAll, thumbnailSrc, noteAction, personalListing=false,
  sort,
  rowProps,
  open,
  actions,
}: {
  rows: Row[];
  sortKey: FileSortKey;
  descending: boolean;
  writable: boolean;
  thumbnailSrc?:(item:Row)=>string|undefined;
  noteAction?:(item: Row)=>ReactNode;
  team?:boolean; selectAll?:ReactNode; personalListing?:boolean;
  selection?: (item: Row) => ReactNode;
  sort: (key: FileSortKey) => void;
  rowProps: (item: Row) => HTMLAttributes<HTMLElement>;
  open: (item: Row, body: ReactNode) => ReactNode;
  actions: (item: Row) => ReactNode;
}) {
  const {t:localizedUi,text:localize,language}=useUiLocale();

  const catalogLabel = useCatalogLabel();
  const actionsWidth = team ? 42 : writable ? editorActionsWidth : readerActionsWidth;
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
          valid[column.key] = column.key === 'name' ? Math.max(column.min, saved.name) : bounded(saved[column.key], column.min);
      }
      setWidths(valid);
    } catch {}
  }, []);
  function saveWidth(
    key: FileSortKey,
    width: number | undefined,
    min: number,
    max: number,
  ) {
    const next = {...widths};
    if (width === undefined) delete next[key];
    else next[key] = Math.max(min, Math.min(max, Math.round(width)));
    setWidths(next);
    try {
      localStorage.setItem(widthKey, JSON.stringify(next));
    } catch {}
  }
  const compact = available > 0 &&
    available < fullTableWidth + actionsWidth + selectionWidth;
  const visibleColumns: readonly (typeof columns)[number][] =
    personalListing && available>0 && available<510 ? teamColumns.filter(c=>c.key==='name'||c.key==='size') : team ? teamColumns : compact ? compactColumns : columns;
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
  const rightBudget = capacity - actionsWidth - selectionWidth;
  const autoName = rightBudget - preferred.slice(1).reduce((sum, width) => sum + width, 0);
  const title = Math.min(
    team && widths.name === undefined ? Math.max(columns[0].min, autoName) : Math.min(preferred[0], team ? Infinity : maxWidth),
    capacity - minimum + columns[0].min,
  );
  const availableSlack = capacity - minimum - (title - columns[0].min);
  const rightScale =
    rightSlack > 0 ? Math.min(1, availableSlack / rightSlack) : 1;
  const rendered = visibleColumns.map((column, index) =>
    index === 0
      ? title
      : column.min + Math.floor((preferred[index] - column.min) * rightScale),
  );
  // A fixed-layout table spreads unassigned pixels over every column, including
  // a manually resized one. Keep saved widths exact and share spare space
  // among the remaining metadata columns when the name is explicitly sized.
  let spare = Math.max(0, rightBudget - rendered.reduce((sum, width) => sum + width, 0));
  if (team) {
    const flexible = visibleColumns.map((column, index) => index > 0 && widths[column.key] === undefined ? index : -1).filter(index => index >= 0);
    flexible.forEach((index, position) => {
      const extra = Math.floor(spare / (flexible.length - position));
      rendered[index] += extra;
      spare -= extra;
    });
  }
  return (
    <div
      ref={scroll}
      className="file-table-scroll"
      tabIndex={0}
      role="region"
      aria-label={localizedUi("ui.scroll-file-list")}
    >
      <table
        className="file-table"
        data-layout={compact ? 'compact' : 'full'}
        aria-label={localizedUi("ui.file-list")}
        style={{ minWidth: minimum }}
      >
        <colgroup>
          {selection && <col style={{width:selectionWidth}} />}
          {visibleColumns.map((column, index) => (
            <col key={column.key} style={{ width: rendered[index] }} />
          ))}
          <col style={{ width: team ? actionsWidth + spare : actionsWidth }} />
        </colgroup>
        <thead>
          <tr>
            {selection && <th className="catalog-selection-cell" scope="col" aria-label={localizedUi("ui.select")}>{selectAll}</th>}
            {visibleColumns.map(({ key, label, min, width: defaultWidth }, index) => {
              const width = rendered[index];
              const maximum = team && key==='name' ? capacity - minimum + min : Math.min(maxWidth, capacity - minimum + min);
              return (
                <th
                  key={key}
                  data-column={key}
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
                    aria-label={label + localizedUi("ui.sort")}
                    onClick={() => sort(key)}
                  >
                    {localize(label)}{' '}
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
                    aria-label={label + localizedUi("ui.column-width")}
                    aria-valuemin={min}
                    aria-valuemax={maximum}
                    aria-valuenow={width}
                    className="file-table-resize"
                    title={localizedUi("ui.drag-or-use-arrow-keys-to")}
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
                      saveWidth(key, team ? undefined : defaultWidth, min, maximum)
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
            <th scope="col" aria-label={team ? localizedUi("ui.item-actions") : undefined}>{!team && (writable ? localizedUi("ui.manage-2") : localizedUi("ui.information"))}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const cover=thumbnailSrc ? thumbnailSrc(item) : item.thumbnail?.image ? '/api/files/'+item.id+'/thumbnail' : undefined;
            const category = item.folder
              ? '—'
              : catalogLabel(item.document_type);
            const detail = [localize(fileType(item)), item.folder || personalListing ? null : category, item.project]
              .filter(Boolean)
              .join(' · ');
            return (
              <tr key={item.id} {...rowProps(item)}>
                {selection && <td className="catalog-selection-cell">{selection(item)}</td>}
                <td className="file-table-entry">
                  <div className="file-table-entry-content">
                  {open(
                    item,
                    <span
                      className="file-table-name"
                      data-folder={item.folder || undefined}
                    >
                      <span className="file-table-thumb" data-svn={item.folder&&(item.svn||item.svnLinked)?true:undefined} aria-hidden="true">
                        {item.folder ? <DriveFolderIcon /> : <DocumentArt name={item.name} src={cover}/>}
                      </span>
                      <span className="file-table-label">
                        <span className="file-table-title" title={item.name}>
                          {!item.location && <SvnMark name={item.name} folder={item.folder}/>}
                          {item.name}
                        </span>
                        <LabelMarks item={item}/>
                        {compact && (!team||!item.folder) && (
                          <span className="file-table-detail" title={detail}>
                            {detail}
                          </span>
                        )}
                        {!!item.location?.length && <small className="search-entry-location">{item.location.join(' / ')}</small>}
                        {item.note_match && <small className="search-entry-location note-search-match" title={item.note_match.snippet}><LocalizedUiText id="ui.matched-in-note"/> {item.note_match.title}<br/>{item.note_match.snippet}</small>}
                        {!team && !item.folder && <FileKeywords keywords={item.keywords} />}
                      </span>
                      {item.folder && item.file_count !== undefined && (
                        <small
                          title={localizedUi("ui.files-including-descendants-2") + item.file_count + localizedUi("ui.items-2")}
                        >
                          {item.file_count}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></small>
                      )}
                    </span>,
                  )}
                  {noteAction?.(item)}
                  </div>
                </td>
                {visibleColumns.slice(1).map(({key})=>{
                  switch(key){
                    case 'format': return <td key={key}>{localize(fileType(item))}</td>;
                    case 'category': return <td key={key} title={category}>{category}</td>;
                    case 'project': return <td key={key} title={item.project ?? undefined}>{item.project ?? '—'}</td>;
                    case 'size': return <td key={key} className="file-table-size" title={item.size == null ? undefined : item.size.toLocaleString(language)+localizedUi("ui.bytes-2")}>{fileSize(item.size)}</td>;
                    case 'date': return <td key={key}>{item.svnOnly?<SvnOnlyLabel/>:item.registered_at ? <time dateTime={item.registered_at} title={new Date(item.registered_at).toLocaleString(language)}>{new Date(item.registered_at).toLocaleDateString(language)}</time> : '—'}</td>;
                  }
                })}
                <td className="file-table-actions">{actions(item)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
