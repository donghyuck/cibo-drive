import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';

export const legacyStorageId = 1;

// Credentials stay outside the catalog and its database dump. Never fall back
// to the OCI bucket when a registered secondary binding is unavailable.
export function configuredStorage(env, makeTarget = storageTarget) {
  const mode = env.CIBO_STORAGE_BINDING_MODE || 'managed';
  if (!['managed', 'recovery'].includes(mode))
    throw new Error('Invalid CIBO_STORAGE_BINDING_MODE');
  const managed = new Map();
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
    fromRecord(row) {
      if (mode === 'recovery' || !row.sealed_credentials)
        return resolveStorage(row.storage_id);
      const previous = managed.get(row.storage_id);
      if (previous?.revision === row.sealed_credentials) return previous.target;
      const target = makeTarget(
        row,
        openSecret(env, credentialContext(row), row.sealed_credentials),
      );
      managed.set(row.storage_id, { revision: row.sealed_credentials, target });
      return target;
    },
    closeStorage() {
      for (const { target } of managed.values()) target.s3.destroy();
      for (const { s3 } of bindings.values()) s3.destroy();
    },
  };
}

export function sealSecret(env, context, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(env), iv);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(value), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function masterKey(env) {
  const value = env.CIBO_STORAGE_MASTER_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value))
    throw new Error('Configure CIBO_STORAGE_MASTER_KEY');
  return Buffer.from(value, 'hex');
}

export function openSecret(env, context, value) {
  const bytes = Buffer.from(value, 'base64');
  const cipher = createDecipheriv(
    'aes-256-gcm',
    masterKey(env),
    bytes.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(
      'utf8',
    ),
  );
}

export function credentialContext(row) {
  return JSON.stringify([
    'storage',
    row.storage_id,
    row.endpoint,
    row.region,
    row.bucket,
  ]);
}

export function storageTarget(row, credentials) {
  return {
    bucket: row.bucket,
    s3: new S3Client({
      region: row.region,
      endpoint: row.endpoint,
      forcePathStyle: true,
      credentials,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      maxAttempts: 2,
    }),
  };
}
