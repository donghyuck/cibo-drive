import { useDriveLocale } from '../../shared/i18n/drive-language';
import { LabelDetails } from '../team-drive/drive-labels';
import { DocumentIcon } from '../reader/document-art';
import { ArrowUpRight,X } from 'lucide-react';
import { useEffect,useRef,useState,type ReactNode } from 'react';
import { api } from '../../shared/api/drive-api';
import { fileSize } from '../team-drive/file-table';
import { LoadingStatus } from '../workspace/loading-status';

import { type Entry } from './personal-model';
export type OneDrivePermissions = {canRead:boolean;canCreateFiles:boolean;canCreateFolders:boolean;canTrashFiles:boolean;canEditFiles:boolean};

export function permissionUrl(path: string, root: string, item?: string, operation = 'permissions') {
  return path + '/' + operation + '?' + new URLSearchParams({root,...(item ? {item} : {})});
}

export function useOneDrivePermissions(path: string, root?: string) {
  const url = root ? permissionUrl(path,root) : undefined;
  const [status, setStatus] = useState<{url:string; permissions?:OneDrivePermissions}>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api(url, {signal:controller.signal}).then((permissions:OneDrivePermissions) => {
      if (!controller.signal.aborted) setStatus({url,permissions});
    }).catch(() => {
      if (!controller.signal.aborted) setStatus({url});
    });
    return () => controller.abort();
  }, [url]);
  return status?.url === url ? status : undefined;
}

export function fileUrl(path: string, root: string, item: string, operation: 'open' | 'thumbnail' | 'preview' | 'download', medium = false) {
  const query = new URLSearchParams({ root, item });
  if (medium) query.set('size', 'medium');
  return '/api/' + path + '/' + operation + '?' + query;
}

export function PreviewDetailsPanel({onClose, children,title}: {title?:string;onClose: () => void; children: ReactNode}) {
  const {label} = useDriveLocale();
  const [closing, setClosing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function close() {
    if (timer.current !== undefined) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose();
      return;
    }
    setClosing(true);
    timer.current = setTimeout(onClose, 160);
  }
  return <aside className="personal-file-details" aria-label={label('파일 정보','File details')}
    data-closing={closing || undefined} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
    }}>
    <header>
      <h2>{title ?? label('파일 정보','File details')}</h2>
      <button type="button" disabled={closing} onClick={close} aria-label={label('파일 정보 닫기','Close file details')}>
        <X size={18} aria-hidden />
      </button>
    </header>
    {children}
  </aside>;
}

export function PreviewMedia({src, alt, pdf = false, fallback}: {src:string;alt:string;pdf?:boolean;fallback?:string}) {
  const {label} = useDriveLocale();
  const [status, setStatus] = useState<'loading'|'ready'|'failed'>('loading');
  if (status === 'failed' && fallback)
    return <PreviewMedia key={fallback} src={fallback} alt={alt} />;
  return <div className="personal-file-preview" data-preview-state={status}>
    {status === 'loading' && <LoadingStatus preview>{label('미리보기를 불러오는 중…','Loading preview…')}</LoadingStatus>}
    {status === 'failed' ? <DocumentIcon name={alt}/> : pdf
      ? <iframe title={label('PDF 미리보기','PDF preview')} src={src} onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />
      : <img src={src} alt={alt} decoding="async" onLoad={() => setStatus('ready')} onError={() => setStatus('failed')} />}
  </div>;
}

export function PersonalFileDetails({ navigation, thumbnailOnly=false, entry, path, root, onClose, location }: {
  navigation?:ReactNode; thumbnailOnly?:boolean; entry: Pick<Entry, 'id'|'name'|'preview'> & Partial<Pick<Entry, 'size'|'mimeType'|'createdAt'|'modifiedAt'>>;
  path: string; root: string; onClose: () => void; location?: string;
}) {
  const { label } = useDriveLocale();
  const mybox=path.startsWith('personal-drives/mybox/');
  const google=path.startsWith('personal-drives/google/');
  const preview = fileUrl(path, root, entry.id, 'preview');
  const thumbnail = fileUrl(path, root, entry.id, 'thumbnail', true);
  const date = (value: string) => new Date(value).toLocaleString(label('ko-KR', 'en-US'));
  const fileType = entry.name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? entry.mimeType;
  return (
    <PreviewDetailsPanel title={entry.name} onClose={onClose}>
      {navigation}
      <LabelDetails items={[entry]}/>
      {!mybox&&!google&&<PreviewMedia key={preview} src={!thumbnailOnly && (entry.preview==='pdf' || entry.preview==='image') ? preview : thumbnail} alt={entry.name}
        pdf={!thumbnailOnly && entry.preview === 'pdf'} fallback={!thumbnailOnly && entry.preview === 'image' ? thumbnail : undefined} />}
      <dl>
        {fileType && <><dt>{label('형식', 'Type')}</dt><dd>{fileType}</dd></>}
        {entry.size != null && <><dt>{label('크기', 'Size')}</dt><dd>{fileSize(entry.size)}</dd></>}
        {location && <><dt>{label('위치','Location')}</dt><dd>{location}</dd></>}
        {entry.createdAt && <><dt>{label('생성일', 'Created')}</dt><dd>{date(entry.createdAt)}</dd></>}
        {entry.modifiedAt && <><dt>{label('수정일', 'Modified')}</dt><dd>{date(entry.modifiedAt)}</dd></>}
      </dl>
      {!(mybox && navigation && !entry.preview) && <a className="personal-item-link" href={fileUrl(path, root, entry.id, 'open')} target="_blank" rel="noreferrer">
        {mybox?label('MYBOX 파일 다운로드','Download MYBOX file'):google?label('Google Drive에서 원문 열기','Open original in Google Drive'):label('OneDrive에서 원문 열기', 'Open original in OneDrive')}<ArrowUpRight size={14} aria-hidden />
      </a>}
    </PreviewDetailsPanel>
  );
}
