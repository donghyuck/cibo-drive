import {ArrowUp,ChevronDown,Folder,FolderPlus,Upload} from 'lucide-react';
import {useAnchoredPopover} from './anchored-popover';
type Place={id:string;name:string};
export function PathPicker({name,ancestors,childrenFolders,navigate,create,upload,disabled}:{name:string;ancestors:Place[];childrenFolders:Place[];navigate:(id:string)=>void;create?:()=>void;upload?:()=>void;disabled?:boolean}){
  const p=useAnchoredPopover('start');
  function choose(action:()=>void){p.close();action()}
  return <><button type="button" disabled={disabled} aria-current="page" className="choice-trigger" ref={p.trigger} popoverTarget={p.id} aria-expanded={p.open} aria-label={name+' 경로 메뉴'}>{name}<ChevronDown size={15}/></button>
    <span className="td-path-menu choice-menu choice-options" id={p.id} popover="auto" role="group" aria-label="폴더 경로 선택" ref={p.panel as React.RefObject<HTMLSpanElement|null>} onToggle={e=>p.setOpen(e.newState==='open')}>
      {ancestors.map(a=><button type="button" key={a.id} onClick={()=>choose(()=>navigate(a.id))}><ArrowUp size={16}/>{a.name}</button>)}
      {childrenFolders.map(f=><button type="button" key={f.id} onClick={()=>choose(()=>navigate(f.id))}><Folder size={16}/>{f.name}</button>)}
      {(create||upload) && <span className="td-path-actions">
        {create && <button type="button" onClick={()=>choose(create)}><FolderPlus size={16}/>새 폴더</button>}
        {upload && <button type="button" onClick={()=>choose(upload)}><Upload size={16}/>파일 올리기</button>}
      </span>}
    </span></>
}
