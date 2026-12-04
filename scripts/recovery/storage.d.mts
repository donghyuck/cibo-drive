import type { S3Client } from '@aws-sdk/client-s3';
export const legacyStorageId: 1;
export function configuredStorage(env: NodeJS.ProcessEnv): {
  resolveStorage(id: number): { s3: S3Client; bucket: string };
  closeStorage(): void;
};
