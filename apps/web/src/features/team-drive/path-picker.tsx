import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {ArrowUp,ChevronDown,Folder,FolderPlus,Upload} from 'lucide-react';
import {useAnchoredPopover} from '../../shared/ui/anchored-popover';
type Place={id:string;name:string};
export function PathPicker({name,ancestors,childrenFolders,navigate,create,upload,disabled}:{name:string;ancestors:Place[];childrenFolders:Place[];navigate:(id:string)=>void;create?:()=>void;upload?:()=>void;disabled?:boolean}){
  const {t:localizedUi}=useUiLocale();

  const p=useAnchoredPopover('start');
  function choose(action:()=>void){p.close();action()}
  return <><button type="button" disabled={disabled} aria-current="page" className="choice-trigger" ref={p.trigger} popoverTarget={p.id} aria-expanded={p.open} aria-label={name+localizedUi("ui.path-menu")}>{name}<ChevronDown size={15}/></button>
    <span className="td-path-menu choice-menu choice-options" id={p.id} popover="auto" role="group" aria-label={localizedUi("ui.choose-folder-path")} ref={p.panel as React.RefObject<HTMLSpanElement|null>} onToggle={e=>p.setOpen(e.newState==='open')}>
      {ancestors.map(a=><button type="button" key={a.id} onClick={()=>choose(()=>navigate(a.id))}><ArrowUp size={16}/>{a.name}</button>)}
      {childrenFolders.map(f=><button type="button" key={f.id} onClick={()=>choose(()=>navigate(f.id))}><Folder size={16}/>{f.name}</button>)}
      {(create||upload) && <span className="td-path-actions">
        {create && <button type="button" onClick={()=>choose(create)}><FolderPlus size={16}/><LocalizedUiText id="ui.new-folder"/></button>}
        {upload && <button type="button" onClick={()=>choose(upload)}><Upload size={16}/><LocalizedUiText id="ui.upload-files"/></button>}
      </span>}
    </span></>
}
