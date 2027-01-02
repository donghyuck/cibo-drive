import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import {useEffect,useState} from 'react';
import {ChevronDown,ChevronRight,Folder,Check} from 'lucide-react';
import {api} from '../../shared/api/drive-api';

export type SyncSettings={connectionId:string;address:string;path:string;create:boolean;update:boolean;delete:boolean;push?:{create:boolean;update:boolean;delete:boolean}};
type Props={connectionId:string;name:string;path:string;selected:string|null;select:(path:string)=>void;root?:boolean};

export function SvnDirectoryPicker({connectionId,name,path,selected,select,root=false}:Props){
  const {label}=useDriveLocale();
  const [expanded,setExpanded]=useState(root);
  const [names,setNames]=useState<string[]>();
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    if(!expanded||names)return;
    const controller=new AbortController();
    api('personal-svn/'+encodeURIComponent(connectionId)+'/directories?'+new URLSearchParams({path}),{signal:controller.signal})
      .then(data=>{if(!controller.signal.aborted)setNames(data.directories)})
      .catch(reason=>{if(!controller.signal.aborted)setError(reason.message)});
    return ()=>controller.abort();
  },[expanded,names,connectionId,path,retry]);
  return <li>
    <div className="svn-tree-row" data-selected={selected===path}>
      <button type="button" aria-expanded={expanded} aria-label={name+' '+(expanded?label('접기','Collapse'):label('펼치기','Expand'))}
        onClick={()=>setExpanded(!expanded)}>{expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}</button>
      <button type="button" aria-pressed={selected===path} disabled={root&&!names} onClick={()=>select(path)}>
        <Folder size={16}/>{name}{selected===path&&<Check size={15}/>}</button>
    </div>
    {expanded&&(error?<div><small role="alert"><UiMessage text={error}/></small><button type="button" onClick={()=>{setError('');setRetry(n=>n+1)}}>{label('다시 시도','Retry')}</button></div>
      :names?.length?<ul>{names.map(n=><SvnDirectoryPicker key={n} connectionId={connectionId} name={n} path={path?path+'/'+n:n} selected={selected} select={select}/>)}</ul>
      :<small>{names?label('하위 폴더 없음','No subfolders'):label('폴더 조회 중…','Loading folders…')}</small>)}
  </li>;
}
