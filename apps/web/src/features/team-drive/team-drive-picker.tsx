import {Check,ChevronDown} from 'lucide-react';
import {useAnchoredPopover} from '../../shared/ui/anchored-popover';
import {StorageProviderIcon,storageProvider} from '../workspace/storage-provider';
import {useDriveLocale} from '../../shared/i18n/drive-language';
import type {StorageRoot} from '../settings/storage-settings';

export function TeamDrivePicker({roots,current,disabled,choose,personal=false}:{personal?:boolean;roots:Pick<StorageRoot,'id'|'provider'|'folderName'>[];current:string;disabled:boolean;choose:(id:string)=>void}){
  const p=useAnchoredPopover('start'),{label}=useDriveLocale();
  const drive=roots.find(root=>root.id===current);
  function show(){
    p.panel.current?.showPopover();
    p.panel.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({preventScroll:true});
  }
  if(!drive)return null;
  return <><button className="td-drive-trigger choice-trigger" type="button" ref={p.trigger} popoverTarget={p.id} disabled={disabled}
    aria-label={(personal?label('개인 드라이브 선택','Select personal drive'):label('팀 드라이브 선택','Select team drive'))+' · '+drive.folderName} aria-haspopup="listbox" aria-expanded={p.open} aria-controls={p.id}
    onClick={e=>{e.preventDefault();if(p.panel.current?.matches(':popover-open'))p.close();else show()}}
    onKeyDown={e=>{if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();show()}}}>
    <StorageProviderIcon provider={drive.provider}/><strong>{drive.folderName}</strong><ChevronDown size={15}/></button>
    <span className="td-drive-options choice-menu choice-options" role="listbox" aria-label={personal?label('개인 드라이브','Personal drives'):label('팀 드라이브','Team drives')} popover="auto" ref={p.panel as React.RefObject<HTMLSpanElement|null>} id={p.id} onToggle={e=>p.setOpen(e.newState==='open')}
      onKeyDown={e=>{
        const opts=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button')),idx=opts.indexOf(document.activeElement as HTMLButtonElement);
        const next=e.key==='Home'?0:e.key==='End'?opts.length-1:e.key==='ArrowDown'?(idx+1)%opts.length:e.key==='ArrowUp'?(idx+opts.length-1)%opts.length:null;
        if(next!==null){e.preventDefault();opts[next]?.focus()}else if(e.key==='Escape'){e.preventDefault();p.close();p.trigger.current?.focus()}
      }}>
      {roots.map(root=><button type="button" role="option" aria-selected={root.id===current} key={root.id} onClick={()=>{p.close();p.trigger.current?.focus();if(personal || root.id!==current)choose(root.id)}}>
        <StorageProviderIcon provider={root.provider}/><span><strong>{root.folderName}</strong><small>{storageProvider(root.provider).name}</small></span>{root.id===current && <Check size={16}/>}
      </button>)}
    </span></>;
}
