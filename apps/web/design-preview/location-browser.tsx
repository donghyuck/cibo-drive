import {CloseButton} from '../app/workspace-buttons';
import {StorageProviderIcon,storageProvider} from '../app/storage-provider';
import type {StorageRoot} from '../app/storage-settings';
import {StorageUsage} from '../app/storage-usage';
import {sampleStorageCapacity} from './storage-capacity';
import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {Settings2} from 'lucide-react';
import {designPreview} from './locations';
import {useDriveLocale} from '../app/drive-language';

export function DriveConnectionLayout({connection,permissions,management,children}:{
  connection?:Pick<StorageRoot,'id'|'name'|'provider'> & {personal?:boolean;agent?:boolean};
  permissions?:ReactNode;
  management?:(close:()=>void)=>ReactNode;
  children:(trigger?:ReactNode)=>ReactNode;
}) {
  const {label}=useDriveLocale();
  const infoLabel = label('연결 정보','Connection details');
  const [open,setOpen]=useState(false);
  const show=Boolean(connection && open);
  const panelId=useId();
  const triggerRef=useRef<HTMLButtonElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (show) dismissRef.current?.focus({preventScroll:true}); }, [show]);
  function close() {
    setOpen(false);
    triggerRef.current?.focus({preventScroll:true});
  }
  const trigger=connection && <button ref={triggerRef} type="button" className="drive-connection-trigger"
    title={infoLabel} aria-label={infoLabel} aria-expanded={show} aria-controls={panelId}
    onClick={()=>setOpen(!open)}><Settings2 size={16}/></button>;
  return <div className="drive-connection-layout" data-panel-open={show}>
    <div className="drive-connection-main">{children(trigger)}</div>
    {connection && <aside id={panelId} hidden={!show} className="drive-connection-panel" aria-label={infoLabel} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
    }}>
      <header><strong>{infoLabel}</strong><CloseButton ref={dismissRef} label={label('연결 정보 닫기','Close connection details')} onClick={close}/></header>
      <details open>
        <summary>저장소</summary>
        <dl>
          <dt>드라이브</dt><dd>{connection.name}</dd>
          <dt>유형</dt><dd>{connection.personal ? '개인 드라이브' : '팀 드라이브'}</dd>
          <dt>서비스</dt><dd className="drive-connection-provider"><StorageProviderIcon provider={connection.provider}/>{connection.provider==='OneDrive' ? 'Microsoft OneDrive' : storageProvider(connection.provider).name}</dd>
        </dl>
      </details>
      {designPreview && <details open><summary>저장소 용량</summary>
        <StorageUsage capacity={sampleStorageCapacity[connection.id]} scope={connection.personal ? 'Microsoft 계정 통합 저장소 · 샘플' : 'Cibo 관리 파일 · 샘플'}/>
      </details>}
      {!connection.personal && <details open><summary>문서 관리</summary><p>Cibo Drive에서 파일 메타데이터와 검색 색인을 관리합니다.</p></details>}
      {show && permissions && <details open><summary>{label('권한','Permissions')}</summary>{permissions}</details>}
      {show && management?.(close)}
      {connection.agent !== undefined && <details open><summary>에이전트 접근</summary><p>{connection.agent ? '읽기 허용' : '읽기 미허용'}</p></details>}
    </aside>}
  </div>;
}
