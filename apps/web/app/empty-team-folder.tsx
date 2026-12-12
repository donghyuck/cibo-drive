import {useId, useRef} from 'react';
import {Folder, Link2, Upload} from 'lucide-react';
import {useDriveLocale} from './drive-language';
import {CloseButton} from './workspace-buttons';

const providers = [
  {name:'SVN',icon:'subversion'},
  {name:'GitLab',icon:'gitlab'},
  {name:'GitHub',icon:'github'},
] as const;

export function EmptyTeamFolder({upload,busy}:{upload:()=>void;busy:boolean}) {
  const {label}=useDriveLocale();
  const dialog=useRef<HTMLDialogElement>(null);
  const title=useId();
  return <section className="empty empty-team-folder">
    <span className="empty-icon"><Folder aria-hidden/></span>
    <h2>{label('폴더가 비어 있습니다','This folder is empty')}</h2>
    <p>{label('파일을 여기에 끌어 놓거나 업로드하세요.','Drop files here or choose files to upload.')}</p>
    <div className="empty-folder-actions">
      <button type="button" className="primary" disabled={busy} onClick={upload}><Upload size={15} aria-hidden/>{label('파일 업로드','Upload files')}</button>
      <button type="button" aria-haspopup="dialog" aria-label={label('저장소 연결 현황','Repository connection availability')} onClick={()=>dialog.current?.showModal()}><Link2 size={15} aria-hidden/>{label('저장소 연결','Connect repository')}<small>{label('준비 중','Coming soon')}</small></button>
    </div>
    <dialog className="folder-repository-status" ref={dialog} aria-labelledby={title}>
      <header><h2 id={title}>{label('저장소 연결','Connect repository')}</h2>
        <CloseButton autoFocus label={label('닫기','Close')} onClick={()=>dialog.current?.close()}/></header>
      <p>{label('팀 폴더와 동기화할 수 있는 저장소 연결을 준비하고 있습니다.','Repository connections for team folder sync are coming soon.')}</p>
      <ul>{providers.map(({name,icon})=><li key={icon}>
        <img src={'/providers/'+icon+'.svg'} alt="" width={18} height={18} data-provider={icon}/>
        <strong>{name}</strong><span>{label('준비 중','Coming soon')}</span>
      </li>)}</ul>
    </dialog>
  </section>;
}
