import {MyboxIcon} from '../personal-drive/mybox';
import {GoogleDriveLogo} from './google-drive-logo';
import { Database } from 'lucide-react';
import { OneDriveLogo } from '../../shared/ui/onedrive-logo';

export function storageProvider(provider: string | null) {
  switch (provider) {
    case 'oci':
      return { name: 'Oracle Cloud Infrastructure', ko: 'OCI Object Storage 버킷을 팀 드라이브에 연결합니다.', en: 'Connect an OCI Object Storage bucket to the team drive.' };
    case 'naver':
      return { name: 'NAVER Cloud', ko: 'NAVER Cloud Object Storage 버킷을 팀 드라이브에 연결합니다.', en: 'Connect a NAVER Cloud Object Storage bucket to the team drive.' };
    default:
      return { name: provider && provider !== 'object' ? provider : 'Object Storage', ko: 'Cibo Drive가 문서 정보와 검색 색인을 관리합니다.', en: 'Cibo Drive manages document metadata and the search index.' };
  }
}

export function StorageProviderIcon({ provider }: { provider: string | null }) {
  return <span className="storage-provider-icon" data-provider={provider} aria-hidden="true">
    {provider === 'oci' ? <span className="storage-oracle-mark" /> :
      provider === 'naver' ? <strong>N</strong> :
      provider === 'MYBOX'?<MyboxIcon/>:provider === 'Google Drive' ? <GoogleDriveLogo/> : provider === 'OneDrive' ? <OneDriveLogo /> : <Database size={19} />}
  </span>;
}
