import type { StorageCapacity } from '../src/features/workspace/storage-usage';

const gib = 1024 ** 3;
export const sampleStorageCapacity: Record<string, StorageCapacity | undefined> = {
  'preview-root': { usedBytes: 48 * gib },
  archive: { usedBytes: 12 * gib },
  'personal-ms': { usedBytes: 18 * gib, totalBytes: 100 * gib },
};
