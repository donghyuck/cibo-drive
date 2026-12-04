import type pg from 'pg';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  configuredStorage,
  storageTarget,
  legacyStorageId,
} from '../../../scripts/recovery/storage.mjs';

export type StorageTarget = { s3: S3Client; bucket: string };
export type StorageSettings = StorageTarget & {
  resolveStorage?: (
    id: number,
    tx?: pg.PoolClient,
  ) => StorageTarget | Promise<StorageTarget>;
};

export function objectStorage(
  env: NodeJS.ProcessEnv,
  db?: pg.Pool,
  makeTarget = storageTarget,
) {
  const stores = configuredStorage(env, makeTarget);
  return {
    ...stores.resolveStorage(legacyStorageId),
    closeStorage: stores.closeStorage,
    async resolveStorage(id: number, tx?: pg.PoolClient) {
      if (!db) return stores.resolveStorage(id);
      const {
        rows: [row],
      } = await (tx ?? db).query(
        'SELECT * FROM object_storage WHERE storage_id=$1',
        [id],
      );
      if (!row) throw new Error('Unknown storage');
      return stores.fromRecord(row);
    },
  };
}

export async function storageFor(
  settings: StorageSettings,
  id: number,
  tx?: pg.PoolClient,
): Promise<StorageTarget> {
  if (settings.resolveStorage) return settings.resolveStorage(id, tx);
  if (id === legacyStorageId) return settings;
  throw new Error(`Unconfigured storage ${id}`);
}

export function objectIdentity(storageId: number, key: string) {
  return storageId + '/' + key;
}
