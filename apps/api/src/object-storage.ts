import type { S3Client } from '@aws-sdk/client-s3';
import {
  configuredStorage,
  legacyStorageId,
} from '../../../scripts/recovery/storage.mjs';

export type StorageTarget = { s3: S3Client; bucket: string };
export type StorageSettings = StorageTarget & {
  resolveStorage?: (id: number) => StorageTarget;
};

export function objectStorage(env: NodeJS.ProcessEnv) {
  const stores = configuredStorage(env);
  return { ...stores.resolveStorage(legacyStorageId), ...stores };
}

export function storageFor(
  settings: StorageSettings,
  id: number,
): StorageTarget {
  if (settings.resolveStorage) return settings.resolveStorage(id);
  if (id === legacyStorageId) return settings;
  throw new Error(`Unconfigured storage ${id}`);
}

export function objectIdentity(storageId: number, key: string) {
  return storageId + '/' + key;
}
