import type { S3Client } from '@aws-sdk/client-s3';
export type Coordinates = { endpoint: string; region: string; bucket: string };
export type Credentials = { accessKeyId: string; secretAccessKey: string };
export type Binding = Coordinates & {
  storage_id: number;
  sealed_credentials: string | null;
};
type Target = { s3: S3Client; bucket: string };
export const legacyStorageId: 1;
export function storageTarget(
  row: Coordinates,
  credentials: Credentials,
): Target;
export function configuredStorage(
  env: NodeJS.ProcessEnv,
  makeTarget?: typeof storageTarget,
): {
  resolveStorage(id: number): Target;
  fromRecord(row: Binding): Target;
  closeStorage(): void;
};
export function credentialContext(
  row: Coordinates & { storage_id: number },
): string;
export function sealSecret(
  env: NodeJS.ProcessEnv,
  context: string,
  value: Credentials | string,
): string;
export function openSecret(
  env: NodeJS.ProcessEnv,
  context: string,
  value: string,
): unknown;
