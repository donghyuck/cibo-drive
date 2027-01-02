import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import type { ComponentProps, ReactNode } from 'react';
import {
  Search, X, ArrowDownAZ,
  ArrowUpZA,
  LockKeyhole,
  PanelRight,
  Plus,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { useDriveLocale } from '../../shared/i18n/drive-language';
import { FileLayoutSwitch } from '../../shared/ui/workspace-buttons';
import type { FileSortKey } from '../team-drive/file-table';
import { WorkspaceHero } from './workspace-hero';

export type DriveTab = 'files' | 'recent';
export type DriveActions = {
  tab: DriveTab;
  changeTab: (tab: DriveTab) => void;
  readOnly: boolean;
  connection?: ReactNode;
  create?: ReactNode;
  extra?: ReactNode;
};
export function DriveHeader({
  scene,
  root,
  path,
  guide,
  heading,
  children,
  actions,
  personal = false,
}: {
  scene?: ComponentProps<typeof WorkspaceHero>['scene'];
  root?: boolean;
  path: ReactNode;
  guide?: ReactNode;
  heading?: ReactNode;
  children?: ReactNode;
  actions?: DriveActions;
  personal?: boolean;
}) {
  const { label } = useDriveLocale();
  const createLabel = label('만들기 또는 업로드', 'Create or upload');
  const lock = label('읽기 전용', 'Read only');
  return (
    <WorkspaceHero
      scene={scene}
      root={root}
      className={
        'folder-top' +
        (personal ? ' workspace-page-banner' : '') +
        (actions ? ' shared-drive-header' : '')
      }
    >
      <div className={actions ? 'team-path-and-guide' : 'path-only'}>
        {path}
        {actions?.readOnly && (
          <span className="drive-read-badge" title={lock} aria-label={lock}>
            <LockKeyhole size={14} aria-hidden />
            <span>{lock}</span>
          </span>
        )}
        {guide}
      </div>
      {(heading || actions || children) && (
        <div className="cover">
          <div className="heading">
            {heading}
            {actions && (
              <div className="td-head-tools">
                <div
                  className="pd-tabs segmented-control"
                  role="group"
                  aria-label={label('파일 보기', 'File views')}
                >
                  {(['files', 'recent'] as const).map((tab) => (
                    <button
                      type="button"
                      key={tab}
                      aria-pressed={actions.tab === tab}
                      onClick={() => {
                        if (actions.tab !== tab) actions.changeTab(tab);
                      }}
                    >
                      {tab === 'files'
                        ? label('내 파일', 'My files')
                        : label('최근 열어본 파일', 'Recently opened')}
                    </button>
                  ))}
                </div>
                {actions.extra}
                {actions.tab === 'files' &&
                  !actions.readOnly &&
                  actions.create && (
                    <details className="td-create">
                      <summary aria-label={createLabel} title={createLabel}>
                        <Plus size={16} aria-hidden />
                        <span>{createLabel}</span>
                      </summary>
                      <div>{actions.create}</div>
                    </details>
                  )}
                {actions.connection}
              </div>
            )}
            {children}
          </div>
        </div>
      )}
    </WorkspaceHero>
  );
}

export function DriveTypes({
  value,
  onChange,
}: {
  value: number;
  onChange: (index: number) => void;
}) {
  const { label } = useDriveLocale();
  return (
    <div
      className="filters segmented-control"
      role="group"
      aria-label={label('항목 종류', 'Item type')}
    >
      {[
        label('전체', 'All'),
        label('폴더', 'Folders'),
        label('파일', 'Files'),
      ].map((text, index) => (
        <button
          key={text}
          type="button"
          aria-pressed={value === index}
          onClick={() => onChange(index)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function DriveSearch({
  value,
  onChange,
  name,
  expanded,
  toggle,
  count = 0,
  controls,
}: {
  value: string;
  onChange: (value: string) => void;
  name?: string;
  expanded: boolean;
  toggle: () => void;
  count?: number;
  controls?: string;
}) {
  const { label } = useDriveLocale();
  const placeholder = label('파일명 검색', 'Search filenames');
  return (
    <>
      <div className="icon-search-field drive-query">
        <Search size={16} aria-hidden/>
        <SearchInput
        aria-label={name ?? placeholder}
        placeholder={placeholder}
        maxLength={200}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        />
        {value && <button type="button" className="ui-round" aria-label={label('검색 지우기','Clear search')}
          onClick={e=>{e.currentTarget.parentElement?.querySelector('input')?.focus();onChange('')}}><X size={16}/></button>}
      </div>
      <button
        type="button"
        className="drive-filter-toggle"
        aria-label={label('검색 필터', 'Search filters')}
        aria-description={
          count
            ? label('적용된 필터 ' + count + '개', 'Active filters: ' + count)
            : undefined
        }
        aria-controls={controls}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <SlidersHorizontal size={16} aria-hidden />
        <span>{label('필터', 'Filters')}</span>
        {count > 0 && <span className="drive-filter-count">{count}</span>}
      </button>
    </>
  );
}

export function DriveDisplay({
  disabled,
  refresh,
  sortKey,
  sort,
  descending,
  reverse,
  grid,
  layout,
  details,
  toggleDetails,
  catalog = false,
  children,
  id,
}: {
  disabled: boolean;
  refresh: () => void;
  sortKey: FileSortKey;
  sort: (key: FileSortKey) => void;
  descending: boolean;
  reverse: () => void;
  grid: boolean;
  layout: (value: 'grid' | 'list') => void;
  details?: boolean;
  toggleDetails: () => void;
  catalog?: boolean;
  children?: ReactNode;
  id?: string;
}) {
  const { label } = useDriveLocale();
  const names = {
    name: '이름',
    date: '등록일',
    size: '크기',
    format: '형식',
    category: '자료 유형',
    project: '프로젝트',
  };
  const refreshLabel = label('목록 새로고침', 'Refresh list');
  return (
    <div className="display">
      <button
        type="button"
        aria-label={refreshLabel}
        title={refreshLabel}
        disabled={disabled}
        onClick={refresh}
      >
        <RefreshCw size={16} aria-hidden />
      </button>
      <div className="drive-sort-fields" id={id}>
        <label className="file-sort-label">
          <Dropdown
            className="form-select"
            aria-label={label('정렬 기준', 'Sort by')}
            value={sortKey}
            onChange={(e) => sort(e.target.value as FileSortKey)}
          >
            <option value="name">{label('이름순', 'Name')}</option>
            <option value="date">{label('등록일순', 'Date added')}</option>
            <option value="size">{label('크기순', 'Size')}</option>
            <option value="format">{label('형식순', 'Format')}</option>
            {catalog && (
              <>
                <option value="category">
                  {label('자료 유형순', 'Document type')}
                </option>
                <option value="project">
                  {label('프로젝트순', 'Project')}
                </option>
              </>
            )}
          </Dropdown>
        </label>
        <button
          type="button"
          className="sort"
          title={label('정렬 방향 전환', 'Reverse sort')}
          aria-label={label(
            names[sortKey] +
              (descending ? ' 오름차순으로 정렬' : ' 내림차순으로 정렬'),
            descending ? 'Sort ascending' : 'Sort descending',
          )}
          onClick={reverse}
        >
          {descending ? <ArrowUpZA size={16} /> : <ArrowDownAZ size={16} />}
        </button>
      </div>
      <FileLayoutSwitch
        className={catalog ? 'switch' : 'switch personal-layout-switch'}
        layout={grid ? 'grid' : 'list'}
        onChange={layout}
      />
      {details !== undefined && (
        <div className="detail-mode segmented-control" role="group" aria-label={label('상세 보기 방식','Detail display')}>
          <button type="button" aria-pressed={!details} onClick={()=>{if(details)toggleDetails?.()}}>
            {label('팝업','Popup')}
          </button>
          <button type="button" className="td-details-toggle" aria-expanded={details} aria-pressed={details} onClick={toggleDetails}>
            <PanelRight size={16}/>{label('세부 정보','Details')}
          </button>
        </div>
      )}
      {children}
    </div>
  );
}
