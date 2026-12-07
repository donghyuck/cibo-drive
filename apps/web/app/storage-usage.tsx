export type StorageCapacity = { usedBytes: number; totalBytes?: number };

export function formatStorageBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = bytes > 0 ? Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10)) : 0;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1024 ** index) + ' ' + units[index];
}

export function StorageUsage({ capacity, scope, english = false }: {
  capacity?: StorageCapacity;
  scope: string;
  english?: boolean;
}) {
  const total = capacity?.totalBytes;
  return <div className="storage-usage">
    <small>{scope}</small>
    {capacity ? <>
      <div className="storage-usage-values">
        <strong>{english ? 'Used' : '사용'} {formatStorageBytes(capacity.usedBytes)}</strong>
        <span>{english ? 'Total' : '전체'} {total === undefined ? (english ? 'Unavailable' : '정보 없음') : formatStorageBytes(total)}</span>
      </div>
      {total !== undefined && total > 0 && <progress className="storage-usage-meter" aria-label={english ? 'Storage used' : '저장소 사용률'} max={total} value={Math.min(capacity.usedBytes, total)} />}
    </> : <small>{english ? 'Capacity information unavailable' : '사용량 정보 없음'}</small>}
  </div>;
}
