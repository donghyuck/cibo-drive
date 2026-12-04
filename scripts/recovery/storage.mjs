import { S3Client } from '@aws-sdk/client-s3';

export const legacyStorageId = 1;

// Credentials stay outside the catalog and its database dump. Never fall back
// to the OCI bucket when a registered secondary binding is unavailable.
export function configuredStorage(env) {
  const bindings = new Map();
  const prefixes = [
    'S3_',
    ...Object.keys(env)
      .filter((name) => /^CIBO_STORAGE_[1-9][0-9]*_S3_BUCKET$/.test(name))
      .map((name) => name.slice(0, -'BUCKET'.length)),
  ];

  function resolveStorage(id) {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid storage ID');
    if (bindings.has(id)) return bindings.get(id);
    const prefix = id === legacyStorageId ? 'S3_' : `CIBO_STORAGE_${id}_S3_`;
    const endpoint = env[prefix + 'ENDPOINT'];
    const bucket = env[prefix + 'BUCKET'];
    const accessKeyId = env[prefix + 'ACCESS_KEY_ID'];
    const secretAccessKey = env[prefix + 'SECRET_ACCESS_KEY'];
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey)
      throw new Error(`Missing configuration for storage ${id}`);
    const address = endpoint.replace(/\/+$/, '');
    if (
      prefixes.some(
        (other) =>
          other !== prefix &&
          env[other + 'BUCKET'] === bucket &&
          env[other + 'ENDPOINT']?.replace(/\/+$/, '') === address,
      )
    )
      throw new Error(`Duplicate bucket binding for storage ${id}`);
    const s3 = new S3Client({
      endpoint,
      region: env[prefix + 'REGION'] || 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    const target = { s3, bucket };
    bindings.set(id, target);
    return target;
  }
  return {
    resolveStorage,
    closeStorage() {
      for (const { s3 } of bindings.values()) s3.destroy();
    },
  };
}
