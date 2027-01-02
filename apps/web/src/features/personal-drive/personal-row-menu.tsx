import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import {LabelButton} from '../team-drive/drive-labels';
import {Ellipsis,Info} from 'lucide-react';
import {useAnchoredPopover} from '../../shared/ui/anchored-popover';

export function PersonalRowMenu({id,google=false,hidePreview=false,name,inspect,open,folder,original,download,rename,replace,move,trash}:{
  id:string;google?:boolean;hidePreview?:boolean;name:string;inspect:()=>void;open:()=>void;folder:boolean;original?:string;download?:string;
  rename?:()=>void;replace?:()=>void;move?:()=>void;trash?:()=>void;
}){
  const {t:localizedUi,label}=useUiLocale();

  const menu=useAnchoredPopover('end');
  return <span className="item-menu">
    <button type="button" className="quick-info" aria-label={name+' · '+localizedUi("ui.details")} onClick={inspect}><Info size={16}/></button>
    <button ref={menu.trigger} type="button" className="icon" title={localizedUi("ui.item-actions")}
    aria-label={name+localizedUi("ui.actions-2")} aria-expanded={menu.open} popoverTarget={menu.id}><Ellipsis size={16}/></button>
    <span id={menu.id} ref={menu.panel} popover="auto" className="pd-row-actions" onToggle={e=>menu.setOpen(e.newState==='open')}
      onClick={e=>{if((e.target as Element).closest('button,a'))menu.close()}}>
      {!hidePreview&&<button onClick={open}>{folder?localizedUi("ui.open-folder-2"):google?localizedUi("ui.open-in-google-drive"):localizedUi("ui.preview")}</button>}<LabelButton menu items={[{id,name}]}/><button onClick={inspect}><LocalizedUiText id="ui.details"/></button>
      {!google&&original && <a href={original} target="_blank" rel="noreferrer"><LocalizedUiText id="ui.open-in-onedrive"/></a>}
      {download && <a href={download} download={name}><LocalizedUiText id="ui.download"/></a>}
      {rename && <button onClick={rename}><LocalizedUiText id="ui.rename"/></button>}{move && <button onClick={move}><LocalizedUiText id="ui.move"/></button>}
      {replace && <button onClick={replace}>{label('파일 교체','Replace file')}</button>}
      {trash && <button onClick={trash}><LocalizedUiText id="ui.move-to-trash"/></button>}
    </span>
  </span>;
}
