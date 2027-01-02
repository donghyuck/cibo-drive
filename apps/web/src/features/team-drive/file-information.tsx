import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {CloseButton} from '../../shared/ui/workspace-buttons';
import { DocumentCatalog } from '../workspace/catalog-fields';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { api } from '../../shared/api/drive-api';
import { fileSize } from './file-table';
import { indexLabels } from '../settings/index-operations';

type FileReference = {id: string; name: string};
type FileInfo = {
  size: number | null;
  registered_at: string | null;
  location: string[];
  knowledge_state: keyof typeof indexLabels;
};

export function FileInformation({file}: {file: FileReference}) {
  const {label,language} = useDriveLocale();
  const [info,setInfo] = useState<FileInfo>();
  const [error,setError] = useState('');
  useEffect(()=>{
    const request = new AbortController();
    void api('files/'+encodeURIComponent(file.id)+'/info',{signal:request.signal}).then((result: FileInfo)=>{
      if (!request.signal.aborted) setInfo(result);
    }).catch((error: Error)=>{
      if (!request.signal.aborted) setError(error.message);
    });
    return ()=>request.abort();
  },[file.id]);

  if (error) return <p role="alert"><UiMessage text={error}/></p>;
  if (!info) return <ContentSkeleton layout="inspector" label={label('파일 정보를 불러오는 중…','Loading file information…')} />;
  return <dl className="file-information-fields">
    <dt>{label('파일 형식','File type')}</dt><dd>{file.name.split('.').pop()?.toUpperCase()}</dd>
    <dt>{label('위치','Location')}</dt><dd>{info.location.join(' / ')}</dd>
    <dt>{label('크기','Size')}</dt><dd>{fileSize(info.size)}</dd>
    <dt>{label('등록일','Date added')}</dt>
    <dd>{info.registered_at ? new Date(info.registered_at).toLocaleDateString(language === 'ko' ? 'ko-KR' : 'en-US') : '—'}</dd>
    <dt>{label('지식화','Index status')}</dt><dd>{indexLabels[info.knowledge_state]}</dd>
  </dl>;
}

export const listFileInfoId = 'drive-list-file-information';

export function ListFileInformation({file, anchor, close}: {
  file: FileReference;
  anchor: HTMLButtonElement;
  close: () => void;
}) {
  const {label} = useDriveLocale();
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);

  useLayoutEffect(()=>{
    const node = panel.current! as HTMLElement & {showPopover(options: {source: HTMLElement}): void};
    function place() {
      if (!anchor.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const width = node.offsetWidth;
      const height = node.offsetHeight;
      node.style.setProperty('--file-info-left',Math.max(12,Math.min(rect.right-width,innerWidth-width-12))+'px');
      node.style.setProperty('--file-info-top',Math.max(12,Math.min(rect.bottom+8,innerHeight-height-12))+'px');
    }
    node.showPopover({source:anchor});
    place();
    dismiss.current?.focus({preventScroll:true});
    const resize = new ResizeObserver(place);
    resize.observe(node);
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    return ()=>{
      resize.disconnect();
      window.removeEventListener('resize',place);
      window.removeEventListener('scroll',place,true);
      if (node.matches(':popover-open')) node.hidePopover();
    };
  },[anchor]);

  function dismissAndRestore() {
    close();
    if (anchor.isConnected) anchor.focus({preventScroll:true});
  }

  return <section id={listFileInfoId} ref={panel} popover="auto" role="dialog"
    aria-labelledby={titleId} className="list-file-information"
    onToggle={event=>{if (event.newState==='closed') close();}}
    onKeyDown={event=>{
      if (event.key!=='Escape') return;
      event.preventDefault();
      dismissAndRestore();
    }}>
    <header className="list-file-information-header">
      <div className="list-file-information-title">
        <small>{label('파일 정보','File information')}</small>
        <h2 id={titleId}>{file.name}</h2>
      </div>
      <CloseButton ref={dismiss} className="icon" onClick={dismissAndRestore}
        label={label('파일 정보 닫기','Close file information')} />
    </header>
    <FileInformation file={file} />
    <DocumentCatalog fileId={file.id} canClassify={false} compact />
  </section>;
}
