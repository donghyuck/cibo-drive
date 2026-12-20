import {LabelButton} from './drive-labels';
import {Ellipsis} from 'lucide-react';
import {useAnchoredPopover} from './anchored-popover';

export function PersonalRowMenu({id,google=false,name,inspect,open,folder,original,download,rename,move,trash}:{
  id:string;google?:boolean;name:string;inspect:()=>void;open:()=>void;folder:boolean;original?:string;download?:string;
  rename?:()=>void;move?:()=>void;trash?:()=>void;
}){
  const menu=useAnchoredPopover('end');
  return <span className="item-menu"><button ref={menu.trigger} type="button" className="icon" title="항목 작업"
    aria-label={name+' 작업'} aria-expanded={menu.open} popoverTarget={menu.id}><Ellipsis size={16}/></button>
    <span id={menu.id} ref={menu.panel} popover="auto" className="pd-row-actions" onToggle={e=>menu.setOpen(e.newState==='open')}
      onClick={e=>{if((e.target as Element).closest('button,a'))menu.close()}}>
      <button onClick={open}>{folder?'폴더 열기':google?'Google Drive에서 열기':'미리보기'}</button><LabelButton menu items={[{id,name}]}/><button onClick={inspect}>상세정보</button>
      {!google&&original && <a href={original} target="_blank" rel="noreferrer">OneDrive에서 열기</a>}
      {download && <a href={download} download={name}>다운로드</a>}
      {rename && <button onClick={rename}>이름 변경</button>}{move && <button onClick={move}>이동</button>}
      {trash && <button onClick={trash}>휴지통으로 이동</button>}
    </span>
  </span>;
}
