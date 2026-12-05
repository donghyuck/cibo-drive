import { HttpError } from './drive-db.js';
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

export function storageOwnedBy(storage: string, space: string) {
  return `EXISTS (SELECT 1 FROM object_storage owner
    WHERE owner.storage_id=${storage} AND owner.owner_space_idntfr=${space})`;
}

export async function requireStorageWrite(
  tx: pg.PoolClient,
  storageId: number,
  space: number,
  reservation?: { storageId: number; generation: number },
) {
  // Hold the shared row lock through the object upload and metadata commit.
  const {
    rows: [storage],
  } = await tx.query(
    'SELECT writes_paused,write_generation FROM object_storage WHERE storage_id=$1 AND owner_space_idntfr=$2 FOR SHARE',
    [storageId, space],
  );
  if (!storage || storage.writes_paused)
    throw new HttpError(409, '이 저장소의 파일 쓰기가 중지되었습니다.');
  if (
    reservation &&
    (reservation.storageId !== storageId ||
      reservation.generation !== storage.write_generation)
  )
    throw new HttpError(
      409,
      '저장소의 쓰기 상태가 바뀌었습니다. 업로드를 다시 예약하세요.',
    );
  return storage.write_generation as number;
}
