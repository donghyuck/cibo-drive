import { useDriveLocale as useUiLocale, UiText as LocalizedUiText, useDriveLocale } from '../../shared/i18n/drive-language';
import {CloseButton} from '../../shared/ui/workspace-buttons';
import {StorageProviderIcon,storageProvider} from './storage-provider';
import type {StorageRoot} from '../settings/storage-settings';
import {StorageUsage} from './storage-usage';
import { sampleStorageCapacity } from '@cibo/demo';
import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {Settings2} from 'lucide-react';
import { designPreview } from '../../shared/preferences';

export function DriveConnectionLayout({connection,permissions,management,children}:{
  connection?:Pick<StorageRoot,'id'|'name'|'provider'> & {personal?:boolean;agent?:boolean};
  permissions?:ReactNode;
  management?:(close:()=>void)=>ReactNode;
  children:(trigger?:ReactNode)=>ReactNode;
}) {
  const {t:localizedUi}=useUiLocale();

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
        <summary><LocalizedUiText id="ui.storage"/></summary>
        <dl>
          <dt><LocalizedUiText id="ui.drive"/></dt><dd>{connection.name}</dd>
          <dt><LocalizedUiText id="ui.type"/></dt><dd>{connection.personal ? localizedUi("ui.personal-drives") : localizedUi("ui.team-drives")}</dd>
          <dt><LocalizedUiText id="ui.service"/></dt><dd className="drive-connection-provider"><StorageProviderIcon provider={connection.provider}/>{connection.provider==='OneDrive' ? 'Microsoft OneDrive' : storageProvider(connection.provider).name}</dd>
        </dl>
      </details>
      {designPreview && <details open><summary><LocalizedUiText id="ui.storage-capacity"/></summary>
        <StorageUsage capacity={sampleStorageCapacity[connection.id]} scope={connection.personal ? 'Microsoft 계정 통합 저장소 · 샘플' : 'Cibo 관리 파일 · 샘플'}/>
      </details>}
      {!connection.personal && <details open><summary><LocalizedUiText id="ui.document-management"/></summary><p><LocalizedUiText id="ui.manage-file-metadata-and-search-indexes"/></p></details>}
      {show && permissions && <details open><summary>{label('권한','Permissions')}</summary>{permissions}</details>}
      {show && management?.(close)}
      {connection.agent !== undefined && <details open><summary><LocalizedUiText id="ui.agent-access-2"/></summary><p>{connection.agent ? localizedUi("ui.read-allowed") : localizedUi("ui.read-not-allowed")}</p></details>}
    </aside>}
  </div>;
}
