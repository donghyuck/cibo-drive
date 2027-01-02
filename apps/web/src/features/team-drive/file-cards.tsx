import { UiText as LocalizedUiText,useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { LabelMarks } from './drive-labels';
import { SvnFileCommit,SvnOnlyLabel,SvnMark } from '../svn/svn-commit';
import { DocumentArt } from '../reader/document-art';
import { FileKeywords } from '../workspace/catalog-fields';
import { type ReactNode,type HTMLAttributes } from 'react';
import {
Eye,ChevronRight,
Folder as FolderIcon
} from 'lucide-react';
import { indexLabels } from '../settings/index-operations';
import { fileSize,fileType } from './file-table';


import type { Folder } from '../../folder';

type Entry = Folder['entries'][number];
type CardProps = {
  pageRows: Entry[];
  grid: boolean;
  teamView: boolean;
  selecting: boolean;
  teamFolder: boolean;
  writable: boolean;
  searchQuery: string;
  selected: string[];
  setSelected: (ids: string[]) => void;
  setInspectedId: (id: string | undefined) => void;
  rowBindings: (item: Entry) => HTMLAttributes<HTMLElement>;
  selectionControl: (item: Entry) => ReactNode;
  entryButton: (item: Entry, body: ReactNode) => ReactNode;
  noteAction: (item: Entry) => ReactNode;
  entryActions: (item: Entry) => ReactNode;
};

export function FileCards({
  pageRows, grid, teamView, selecting, teamFolder, writable, searchQuery,
  selected, setSelected, setInspectedId, rowBindings, selectionControl,
  entryButton, noteAction, entryActions,
}: CardProps) {
  const {t:localizedUi, label} = useUiLocale();
  return (
    <>
      <div className={'list-head' + (grid ? ' hide' : '')}>
        <span><LocalizedUiText id="ui.name"/></span>
        <span><LocalizedUiText id="ui.type"/></span>
        <span><LocalizedUiText id="ui.size"/></span>
        <span><LocalizedUiText id="ui.added"/></span>
        <span />
      </div>
      <ul className={grid ? 'items grid' : 'items'} data-catalog-selecting={(teamView || selecting) || undefined}>
        {pageRows.map((item) => {
          const type = fileType(item);
          const inside = (
            <>
              <span data-svn={item.folder && item.svn && !grid ? true : undefined}
                className={
                  'file-icon ' +
                  (item.folder
                    ? 'folder'
                    : type === 'PDF'
                      ? 'pdf'
                      : 'doc')
                }
              >
                {item.folder ? (grid ? <span className="cover-glyph" data-svn={item.svn?true:undefined} aria-hidden="true"><FolderIcon/></span> : <FolderIcon/>)
                  : <DocumentArt name={item.name} className={type==='PPTX' ? 'art-thumbnail slide-cover' : 'art-thumbnail'}
                      src={item.thumbnail?.image ? '/api/files/'+item.id+'/thumbnail' : undefined}/>}
              </span>
              <span className="filename">
                <span>{!item.location && <SvnMark name={item.name} folder={item.folder}/>}{item.name}</span>
                {item.svnOnly&&<SvnOnlyLabel/>}
                {!!item.location?.length && <small className="search-entry-location">{item.location.join(' / ')}</small>}
                {item.note_match && <small className="search-entry-location" title={item.note_match.snippet}><LocalizedUiText id="ui.matched-in-note"/> {item.note_match.title}<br/>{item.note_match.snippet}</small>}
                {!teamView && !item.folder && <FileKeywords keywords={item.keywords} />}
                {item.folder && item.file_count !== undefined && (
                  <small className="folder-count">
                    {item.file_count === 0
                      ? localizedUi("ui.no-file")
                      : localizedUi("ui.0-files-including-descendants", item.file_count)}
                  </small>
                )}
              </span>
              <LabelMarks item={item}/>
              {(!item.folder||!teamFolder)&&<span className="kind">{type}
                {grid && !item.folder && <> · {fileSize(item.size)}</>}
                {item.knowledge_state && grid && <small className="file-state" data-state={item.knowledge_state}>{indexLabels[item.knowledge_state]}</small>}
              </span>}
              <span className="entry-meta">
                <span
                  aria-label={localizedUi("ui.size")}
                  title={
                    item.size == null
                      ? undefined
                      : item.size.toLocaleString() + localizedUi("ui.bytes-2")
                  }
                >
                  {fileSize(item.size)}
                </span>
                {!item.svnOnly&&<time
                  aria-label={localizedUi("ui.added")}
                  dateTime={item.registered_at ?? undefined}
                  title={
                    item.registered_at
                      ? new Date(item.registered_at).toLocaleString(
                          label('ko-KR','en-US'),
                        )
                      : undefined
                  }
                >
                  {item.registered_at
                    ? new Date(item.registered_at).toLocaleDateString(
                        label('ko-KR','en-US'),
                      )
                    : '—'}
                </time>}
                {teamView && !grid && !item.folder && <span className="entry-format">{type}</span>}
              </span>
              <span className="row-action">
                {item.folder ? <ChevronRight /> : <Eye />}
              </span>
            </>
          );
          if (grid) return <li key={item.id} {...rowBindings(item)} className="file-grid-card" data-picked={teamView && selected.includes(item.id) || undefined}>
            {teamView && !item.svnOnly && <label className="td-tile-pick"><input type="checkbox" aria-label={item.name+localizedUi("ui.select-3")} checked={selected.includes(item.id)} onChange={e=>{setInspectedId(undefined);setSelected(e.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}}/></label>}
            {selecting && !item.folder && <span className="catalog-selection-cell">{selectionControl(item)}</span>}
            {entryButton(item,inside)}
            <footer className="file-grid-footer">
              <span>{item.svnOnly?'SVN':item.registered_at ? localizedUi("ui.added-2")+new Date(item.registered_at).toLocaleDateString(label('ko-KR','en-US')) : item.folder ? '' : localizedUi("ui.no-added-date")}</span>
              {!item.folder&&!item.svnOnly&&!searchQuery&&<SvnFileCommit items={[item]} row/>}{noteAction(item)}{entryActions(item)}
            </footer>
          </li>;
          return (
            <li
              key={item.id}
              {...rowBindings(item)}
              className={writable ? 'manageable' : undefined}
            >
              {(teamView || selecting) && <span className="catalog-selection-cell">{selectionControl(item)}</span>}
              {entryButton(item, inside)}
              {!item.folder&&!item.svnOnly&&!searchQuery&&<SvnFileCommit items={[item]} row/>}{noteAction(item)}{entryActions(item)}
            </li>
          );
        })}
      </ul>
    </>
  );
}
