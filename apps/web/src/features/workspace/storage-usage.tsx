import {Progress} from '../../shared/ui/ui-controls';
import { useDriveLocale, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
export type StorageCapacity = { usedBytes: number; totalBytes?: number };

export function formatStorageBytes(bytes: number, maximumFractionDigits=1) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = bytes > 0 ? Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1,bytes)) / 3)) : 0;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(bytes / 1000 ** index) + ' ' + units[index];
}

export function StorageUsage({ capacity, scope, english = false }: {
  capacity?: StorageCapacity;
  scope: string;
  english?: boolean;
}) {
  const {t:localizedUi}=useUiLocale();

  const {language,text}=useDriveLocale();
  english = english || language==='en';
  const total = capacity?.totalBytes;
  return <div className="storage-usage">
    <small>{text(scope)}</small>
    {capacity ? <>
      <div className="storage-usage-values">
        <strong>{english ? 'Used' : localizedUi("ui.used-3")} {formatStorageBytes(capacity.usedBytes)}</strong>
        <span>{english ? 'Total' : localizedUi("ui.total")} {total === undefined ? (english ? 'Unavailable' : localizedUi("ui.unavailable")) : formatStorageBytes(total)}</span>
      </div>
      {total !== undefined && total > 0 && <Progress className="storage-usage-meter" label={english ? 'Storage used' : localizedUi("ui.storage-used")} max={total} value={Math.min(capacity.usedBytes, total)} />}
    </> : <small>{english ? 'Capacity information unavailable' : localizedUi("ui.capacity-information-unavailable")}</small>}
  </div>;
}
