import {LabelDetails} from './drive-labels';
import {EntryTools} from './entry-tools';
import {SvnDetailsStatus} from '../svn/svn-commit';
import {AiHistory} from '../workspace/ai-history';
import {AiFolderSettings} from '../settings/ai-folder-settings';
import {useEffect,useId,useRef,useState} from 'react';
import {DocumentNotes} from '../reader/document-notes';
import {FileText,NotebookPen,X} from 'lucide-react';
import type {Folder as DriveFolder} from './file-browser';
import {StoragePermissions} from '../settings/storage-permissions';
import {SvnFolderActions} from '../svn/svn-folder-actions';
import {TeamThumbnail} from './team-thumbnail';
import {FileInformation} from './file-information';
import {DocumentCatalog} from '../workspace/catalog-fields';
import {fileSize, fileType} from './file-table';
import {useDriveLocale} from '../../shared/i18n/drive-language';

type Item = DriveFolder['entries'][number];
function SvnFolderDetails({accountId,svn,id,name,writable,uploadAllowed,updated}:{accountId:string;svn:NonNullable<Item['svn']>;id:string;name:string;writable:boolean;uploadAllowed:boolean;updated?:()=>void}) {
  const {label,language,text:localize}=useDriveLocale();
  const group=useId();
  const [disconnect,setDisconnect]=useState(false);
  return <section className="svn-folder-details">
    {writable&&updated&&<SvnDetailsStatus scope={{accountId,id,name,repository:svn.repository,prefix:''}} updated={updated}/>}
    <details name={group}><summary>{label('문서 관리','Document management')}</summary><p>{label('Cibo Drive에서 파일 메타데이터와 검색 색인을 관리합니다.','Cibo Drive manages file metadata and the search index.')}</p></details>
    <details name={group}><summary>{label('권한','Permissions')}</summary><StoragePermissions read createFile={uploadAllowed} createFolder={writable} edit={writable} remove={writable}/></details>
    <details name={group} open><summary>{label('SVN 연결 설정','SVN settings')}</summary>
            <dl><dt>{label('리포지토리','Repository')}</dt><dd>{svn.repository}</dd>
              {svn.address&&<><dt>{label('주소','Address')}</dt><dd>{svn.address}</dd></>}
              <dt>{label('연결 폴더','Linked directory')}</dt><dd>{svn.path||'/'}</dd></dl>
            {[{title:label('SVN → 팀 드라이브 · 가져오기','SVN → Team Drive · Pull'),rights:svn},
              {title:label('팀 드라이브 → SVN · 커밋','Team Drive → SVN · Commit'),rights:svn.push}].map(({title,rights})=><div key={title}><h3>{title}</h3><dl>
              {(['create','update','delete'] as const).map((key,i)=><div key={key}>
                <dt>{label(['생성','변경','삭제'][i],['Create','Update','Delete'][i])}</dt>
                <dd>{rights?.[key]?label('허용','Allowed'):label('차단','Blocked')}</dd>
              </div>)}</dl></div>)}
            {writable&&svn.address&&updated&&<SvnFolderActions key={id} id={id} updated={updated}/>}

            {writable&&updated&&(svn.address||svn.canDisconnect)&&<div className="svn-folder-actions">
              <button type="button" onClick={()=>setDisconnect(true)}>{label('SVN 연결 해제','Disconnect SVN')}</button>
              {disconnect&&<EntryTools item={{id,name,folder:true,svn}} initialAction="disconnect" restore={false} moveFrom={null} close={()=>setDisconnect(false)} changed={()=>{setDisconnect(false);updated()}}/>}
            </div>}
    </details></section>;
}
export function TeamDocumentDetails({navigation,selected,currentFolder,updated,location,close,accountId,writable,uploadAllowed=writable,admin,tab,setTab,noteCount,onNotesChanged,panelId='team-document-details'}:{
  navigation?:React.ReactNode;
  currentFolder?:DriveFolder['current'];uploadAllowed?:boolean;updated?:()=>void;accountId:string;writable:boolean;admin:boolean;
  tab:'info'|'notes';setTab:(tab:'info'|'notes')=>void;
  noteCount:(item:Item)=>number;onNotesChanged:(id:string,count:number)=>void;
  selected:Item[];location:string;close:()=>void;panelId?:string;
}){
  const {label,language,text:localize}=useDriveLocale();
  const focus=selected.length===1?selected[0]:undefined;
  const panel=useRef<HTMLElement>(null);
  const tabId=useId();
  const tabs=[
    {id:'info',name:label('파일 정보','File information'),icon:FileText},
    {id:'notes',name:label('문서 노트','Document notes'),icon:NotebookPen},
  ] as const;
  const fileSelected=Boolean(focus && !focus.folder);
  useEffect(()=>{
    if(!panel.current)return;
    panel.current.scrollTop=0;
    if((focus || tab==='notes') && matchMedia('(max-width: 800px)').matches)
      panel.current.scrollIntoView({block:'nearest'});
  },[tab,focus?.id]);
  const count=(item:Item)=>item.folder ? item.file_count==null?'—':label(item.file_count+'개 파일',item.file_count+' files') : fileSize(item.size);
  const date=(item:Item)=>item.registered_at?new Date(item.registered_at).toLocaleDateString(language):'—';
  return <aside ref={panel} id={panelId} className="td-inspector" aria-label={label('선택 세부 정보','Selection details')}>
      <button type="button" className="td-inspector-close" aria-label={label('세부 정보 닫기','Close details')} onClick={close}><X size={16}/></button>
      {navigation && <div className="inspector-navigation">{navigation}</div>}
      {focus && <h2 className="td-inspector-name">{focus.name}</h2>}
      {fileSelected && <div className="td-inspector-views segmented-control" role="tablist" aria-label={label('파일 세부 정보 보기','File details view')}
        onKeyDown={event=>{
          if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
          event.preventDefault();
          const next=event.key==='Home'?'info':event.key==='End'?'notes':tab==='info'?'notes':'info';
          setTab(next);
          document.getElementById(tabId+'-'+next)?.focus({preventScroll:true});
        }}>
        {tabs.map(({id,name,icon:Icon})=><button key={id} id={tabId+'-'+id} type="button" role="tab"
          aria-selected={tab===id} aria-controls={tabId+'-panel'} tabIndex={tab===id?0:-1} onClick={()=>setTab(id)}>
          <Icon size={15} aria-hidden="true"/><span>{name}</span>
          {id==='notes' && focus && noteCount(focus)>0 && <span className="td-inspector-note-count">{noteCount(focus)}</span>}
        </button>)}
      </div>}
      {selected.length>1 && <LabelDetails items={selected}/>}
      {selected.length>1 && <p className="td-inspector-status">{label(selected.length+'개 항목 선택됨',selected.length+' items selected')}</p>}
      {focus ? <div id={fileSelected?tabId+'-panel':undefined} role={fileSelected?'tabpanel':undefined}
        aria-labelledby={fileSelected?tabId+'-'+tab:undefined} tabIndex={fileSelected?0:undefined}>
        {!focus.folder && tab==='notes'
        ? <DocumentNotes key={focus.id} fileId={focus.id} accountId={accountId} writable={writable} admin={admin}
            onChanged={count=>onNotesChanged(focus.id,count)}/>
        : <>
          <div className="td-inspector-art" data-folder={focus.folder || undefined}><TeamThumbnail key={focus.id} item={focus} tile/></div>
          <LabelDetails items={[focus]}/>
          {focus.folder && focus.svn && <SvnFolderDetails accountId={accountId} key={"svn:"+focus.id} id={focus.id} name={focus.name} svn={focus.svn} writable={writable} uploadAllowed={uploadAllowed} updated={updated}/>}
          {focus.folder && <AiHistory key={"history:"+focus.id} id={focus.id} updated={updated}/>}
          {focus.folder && <AiFolderSettings key={"policy:"+focus.id} id={focus.id}/>}
          {focus.folder
            ? <dl><dt>{label('위치','Location')}</dt><dd>{focus.location?.join(' / ') || location}</dd><dt>{label('유형','Type')}</dt><dd>{localize(fileType(focus))}</dd><dt>{label('등록일','Date added')}</dt><dd>{date(focus)}</dd><dt>{label('크기','Size')}</dt><dd>{count(focus)}</dd></dl>
            : <div key={focus.id}><FileInformation file={focus}/><DocumentCatalog fileId={focus.id} canClassify={false} compact/></div>}
        </>
        }</div>  : !selected.length && currentFolder ? <>
          <h2 className="td-inspector-name">{currentFolder.name}</h2><LabelDetails/>{currentFolder.svn && <SvnFolderDetails accountId={accountId} key={"svn:"+currentFolder.id} id={currentFolder.id} name={currentFolder.name} svn={currentFolder.svn} writable={writable} uploadAllowed={uploadAllowed} updated={updated}/>}
          <AiHistory key={"history:"+currentFolder.id} id={currentFolder.id} updated={updated}/>
          <AiFolderSettings key={"policy:"+currentFolder.id} id={currentFolder.id}/>
        </> : !selected.length && <p className="td-inspector-status">{label('목록에서 항목을 선택하세요.','Select an item in the list.')}</p>}
    </aside>;
}
