import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,Folder,ArrowRightLeft,X} from 'lucide-react';
import {api,post} from '../../shared/api/drive-api';
import {connectionPath} from '../personal-drive/personal-folder-links';
import type {Connection} from '../personal-drive/personal-drives';
import {useDriveLocale} from '../../shared/i18n/drive-language';
type Item={id:string;name:string;folder:boolean;available?:boolean;size:number|null};
type Root={drive:Connection;root:{name:string;id:string}};
export function DriveCopy({parent,title,files,canImport,close,done}:{parent:string;title:string;files:Item[];canImport:boolean;close:()=>void;done:(name:string)=>void}){
 const {label:t}=useDriveLocale();
 const ref=useRef<HTMLDialogElement>(null);
 const [roots,setRoots]=useState<Root[]>([]),[selected,pick]=useState<Root>();
 const [trail,nav]=useState<{id:string;name:string}[]>([]);
 const [items,list]=useState<Item[]>([]),[cursor,more]=useState<string>();
 const [inward,direction]=useState(canImport),[file,choose]=useState<Item>();
 const [name,rename]=useState(''),[error,fail]=useState(''),[busy,wait]=useState(false);
 const [approved,grant]=useState(false),[token,confirm]=useState('');
 const [group,batch]=useState(false),[ids,select]=useState<string[]>([]);
 const current=trail.at(-1);
 function reset(){select([]);choose(undefined);rename('');confirm('');fail('')}
 async function run(action:()=>Promise<void>){
   wait(true);fail('');
   try{await action()}catch(e){fail((e as Error).message)}finally{wait(false)}
 }
 useEffect(()=>{
   const dialog=ref.current!;dialog.showModal();
   void run(async()=>{
     const {connections}:{connections:Connection[]}=await api('personal-drives');
     const all=connections.flatMap(drive=>drive.roots.map(root=>({drive,root})));
     setRoots(all);
     if(!all.length)fail(t('개인 저장소에서 폴더를 먼저 연결하세요.','Connect a personal folder first.'));
   });
   return ()=>dialog.close();
 },[]);
 const point=(v:Root)=>({provider:v.drive.provider,drive:v.drive.id,root:v.root.id});
 async function open(v:Root,path:typeof trail,next?:string){
   reset();
   await run(async()=>{
     const query=new URLSearchParams({root:v.root.id,folder:path.at(-1)!.id});
     if(next)query.set('cursor',next);
     const page=await api(connectionPath(v.drive)+'/folder?'+query);
     const access=v.drive.provider==='mybox'?false:(await post('personal-drives/copy-access',point(v))).active;
     grant(access);pick(v);nav(path);list(next?[...items,...page.entries]:page.entries);more(page.cursor);
   });
 }
 const candidates=inward?items:files;
 async function submit(){
   if(!selected||!current)return;
   if(group){
     await run(async()=>{
       const result=await post('copy-group',{...point(selected),direction:inward?'to_team':'to_personal',team:parent,personal:current.id,items:ids});
       if(result.copied)done(result.completed.length+t('개 항목',' items'));
       else {select([]);fail(result.completed.length+t('개 완료 · 중단 위치 ',' completed · stopped at ')+result.failed+' · '+result.reason)}
     });
     return;
   }
   if(!file)return;
   await run(async()=>{
     const result=await post('copy-file',{...point(selected),direction:inward?'to_team':'to_personal',
       team:inward?parent:file.id,personal:inward?file.id:current.id,name,overwriteToken:token||undefined});
     if(result.copied)done(result.name);else if(result.overwriteToken)confirm(result.overwriteToken);
   });
 }
 return <dialog ref={ref} aria-labelledby="copy-title" className="cd-copy" onCancel={e=>{e.preventDefault();if(!busy)close()}}>
   <style>{'.cd-copy{width:min(520px,94vw);max-height:90dvh;padding:22px;border:1px solid #8799a54d;border-radius:16px;background:Canvas;color:CanvasText;box-shadow:0 16px 64px #0003}.cd-copy::backdrop{background:#10243566}.cd-copy fieldset{padding:0;margin:0;border:0;min-width:0;display:grid;gap:12px}.cd-copy header,.cd-copy footer,.cd-copy button{display:flex;align-items:center;gap:8px}.cd-copy header{justify-content:space-between}.cd-copy h2{margin:0;font-size:18px}.cd-copy button,.cd-copy input,.cd-copy select{padding:9px;border-radius:8px;color:inherit;background:transparent;border:1px solid #8799a56b;font:inherit}.cd-copy select,.cd-copy input{width:100%;min-width:0}.cd-copy label.copy-choice{display:flex;align-items:center;gap:8px;cursor:pointer}.cd-copy label input[type=checkbox]{flex:none;width:16px;height:16px;margin:0;padding:0}.cd-copy option{background:Canvas;color:CanvasText}.cd-copy button{cursor:pointer}.cd-copy button:disabled{opacity:.5}.cd-copy small{overflow-wrap:anywhere}.cd-copy section{max-height:180px;overflow:auto}.cd-copy section button{border:none;width:100%;text-align:left;overflow-wrap:anywhere}.cd-copy button:hover{background:#309b9b18}.cd-copy footer{justify-content:flex-end}.cd-copy footer button{background:#086a70;color:white}.cd-copy [role=alert]{color:light-dark(#9e291a,#ffb8aa)}'}</style>
   <fieldset disabled={busy}>
   <header><ArrowRightLeft size={18}/><h2 id="copy-title">{t('드라이브 간 복사','Copy between drives')}</h2><button aria-label={t('닫기','Close')} onClick={close}><X size={16}/></button></header>
   <small>{t('팀 폴더','Team folder')} · {title}</small>
   <select aria-label={t('복사 방향','Direction')} value={inward?'in':'out'} onChange={e=>{direction(e.target.value==='in');reset()}}>
    {canImport&&<option value="in">{t('개인 → 팀','Personal → Team')}</option>}<option value="out">{t('팀 → 개인','Team → Personal')}</option>
   </select>
   <select aria-label={t('연결 폴더','Connected folder')} value={selected?roots.indexOf(selected):''} onChange={e=>{const v=roots[Number(e.target.value)];void open(v,[v.root])}}>
    <option disabled value="">{t('개인 드라이브 선택','Select personal drive')}</option>
    {roots.map((v,i)=><option key={i} value={i}>{v.drive.provider} · {v.root.name}</option>)}
   </select>
   {selected&&current&&<>
    <small>{trail.map(v=>v.name).join(' / ')}</small>
    {trail.length>1&&<button onClick={()=>open(selected,trail.slice(0,-1))}><ArrowLeft size={14}/>{t('상위 폴더','Parent folder')}</button>}
    <section>{items.filter(i=>i.folder&&i.available!==false).map(i=><button key={i.id} onClick={()=>open(selected,[...trail,i])}><Folder size={15}/>{i.name}</button>)}
    {cursor&&<button onClick={()=>open(selected,trail,cursor)}>{t('더 보기','More')}</button>}</section>
    <label className="copy-choice"><input type="checkbox" checked={group} onChange={e=>{reset();batch(e.target.checked)}}/>{t('여러 파일 또는 폴더 복사','Multiple files or folders')}</label>
    {group?<section>{candidates.filter(i=>i.available!==false).map(i=><label key={i.id} style={{display:'flex',gap:8,padding:5,overflowWrap:'anywhere'}}><input type="checkbox" checked={ids.includes(i.id)} disabled={ids.length>=20&&!ids.includes(i.id)} onChange={e=>select(e.target.checked?[...ids,i.id]:ids.filter(v=>v!==i.id))}/>{i.folder?'▸ ':''}{i.name}</label>)}</section>:<select aria-label={t('원본 파일','Source file')} value={file?.id??''} onChange={e=>{reset();const f=candidates.find(i=>i.id===e.target.value);choose(f);rename(f?.name??'')}}>
      <option value="" disabled>{inward?t('개인 파일 선택','Choose personal file'):t('팀 파일 선택','Choose team file')}</option>
      {candidates.filter(i=>!i.folder&&i.available!==false).map(i=><option key={i.id} value={i.id}>{i.name}</option>)}
    </select>}
    {file&&<input aria-label={t('저장 이름','Save as')} value={name} onChange={e=>{rename(e.target.value);confirm('')}}/>}
    <small>{group?t('하위 폴더 포함 최대 20개 · 파일당 8 MiB · 같은 이름에서 중단','Up to 20 entries including subfolders · 8 MiB per file · Stops on conflicts'):t('파일 1개 · 최대 8 MiB · 원본 유지','One file · Up to 8 MiB · Original retained')}</small>
    {selected.drive.provider!=='mybox'&&<details><summary>{t('ChatGPT 복사 권한','ChatGPT copy access')}</summary>
     <p>{t('이 팀에서 선택한 연결 폴더와 하위 폴더의 목록 조회, 원본 읽기, 파일 생성과 교체를 30분간 허용합니다.','Allow listing, reading, creating and replacing files under this connected root for this team for 30 minutes.')} ({selected.root.name})</p>
     <button onClick={()=>run(async()=>{const r=await post('personal-drives/copy-access',{...point(selected),enable:!approved});grant(!!r.until)})}>{approved?t('권한 해제','Revoke'):t('30분 허용','Allow for 30 minutes')}</button></details>}
    {token&&<strong role="alert">{t('같은 이름의 파일이 있습니다. 대상 파일을 덮어쓸까요?','Same name found. Replace the destination file?')} {name}</strong>}
    <footer><button disabled={group?!ids.length:!file||!name.trim()} onClick={submit}>{token?t('덮어쓰기','Replace'):t('복사','Copy')}</button></footer>
   </>}
   {busy&&<small role="status">{t('처리 중…','Working…')}</small>}
   {error&&<strong role="alert">{error}</strong>}
   </fieldset>
 </dialog>
}
