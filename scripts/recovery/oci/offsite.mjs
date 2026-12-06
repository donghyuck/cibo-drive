import { createReadStream } from 'node:fs';
import { mkdir, rmdir } from 'node:fs/promises';
import { Agent } from 'node:https';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CircuitBreaker,
  InstancePrincipalsAuthenticationDetailsProviderBuilder,
  NoRetryConfigurationDetails,
} from 'oci-common';
import { ObjectStorageClient } from 'oci-objectstorage';
import { digest, digestFile } from '../state.mjs';

const prefix = 'server/';
const partBytes = 16 * 1024 ** 2;
const multipartThreshold = 64 * 1024 ** 2;
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const transientCodes = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const archivePattern = /^cibo-\d{8}T\d{6}Z\.tar\.gz\.age$/;
function key(name) {
  if (!archivePattern.test(name)) throw Error('Invalid backup archive name');
  return prefix + name;
}

export function openObjectStorageClient(authenticationDetailsProvider) {
  // An explicit Node agent selects the SDK's Node stream transport.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const client = new ObjectStorageClient(
    { authenticationDetailsProvider },
    {
      // Read each error body once and retain the SDK's one-hour request limit.
      circuitBreaker: new CircuitBreaker({ disableClientCircuitBreaker: true }),
      httpOptions: { agent, timeout: 60 * 60 * 1000 },
    },
  );
  return {
    client,
    close() {
      try {
        client.close();
      } finally {
        agent.destroy();
      }
    },
  };
}

function isTransient(error) {
  return (
    transientStatuses.has(error.statusCode) ||
    transientCodes.has(error.code ?? error.cause?.code)
  );
}

async function uploadPart(client, upload, path, start, contentLength, partNum) {
  for (let attempt = 1; ; attempt++) {
    const body = createReadStream(path, {
      start,
      end: start + contentLength - 1,
    });
    try {
      const { eTag } = await client.uploadPart({
        ...upload,
        uploadPartNum: partNum,
        contentLength,
        uploadPartBody: body,
        retryConfiguration: NoRetryConfigurationDetails,
      });
      if (!eTag) throw Error('Multipart upload part did not return an ETag');
      return { partNum, etag: eTag };
    } catch (error) {
      if (attempt === 3 || !isTransient(error)) throw error;
    } finally {
      body.destroy();
    }
    await delay(1000 * attempt);
  }
}

async function uploadSingle(client, bucket, path, objectName, expected) {
  const body = createReadStream(path);
  try {
    await client.putObject({
      ...bucket,
      objectName,
      ifNoneMatch: '*',
      contentLength: expected.size,
      putObjectBody: body,
      opcMeta: { sha256: expected.sha256 },
      retryConfiguration: NoRetryConfigurationDetails,
    });
  } finally {
    body.destroy();
  }
}

async function uploadArchive(client, bucket, path, objectName, expected) {
  if (expected.size <= multipartThreshold)
    return uploadSingle(client, bucket, path, objectName, expected);

  // Send fixed-size ranges sequentially to limit bytes in flight.
  let multipartUpload;
  try {
    ({ multipartUpload } = await client.createMultipartUpload({
      ...bucket,
      ifNoneMatch: '*',
      createMultipartUploadDetails: {
        object: objectName,
        metadata: { 'opc-meta-sha256': expected.sha256 },
      },
      retryConfiguration: NoRetryConfigurationDetails,
    }));
  } catch (error) {
    // Some backup principals may create new objects but cannot start multipart uploads.
    if (
      error.statusCode !== 403 &&
      !(error.statusCode === 404 && error.serviceCode === 'NotAuthorizedOrNotFound')
    )
      throw error;
    console.warn('OCI multipart access denied; using conditional streaming PUT');
    return uploadSingle(client, bucket, path, objectName, expected);
  }
  const upload = { ...bucket, objectName, uploadId: multipartUpload.uploadId };
  const partsToCommit = [];
  try {
    for (let start = 0; start < expected.size; start += partBytes) {
      const contentLength = Math.min(partBytes, expected.size - start);
      const partNum = partsToCommit.length + 1;
      partsToCommit.push(
        await uploadPart(client, upload, path, start, contentLength, partNum),
      );
    }
    await client.commitMultipartUpload({
      ...upload,
      ifNoneMatch: '*',
      commitMultipartUploadDetails: { partsToCommit },
      retryConfiguration: NoRetryConfigurationDetails,
    });
  } catch (error) {
    try {
      await client.abortMultipartUpload(upload);
    } catch {
      console.error('Unable to abort incomplete OCI backup multipart upload');
    }
    throw error;
  }
}

async function sendAndVerify(client, bucket, path, budget, source) {
  if (!Number.isSafeInteger(budget) || budget < 1)
    throw Error('Invalid remote capacity');
  const objectName = key(basename(path));
  const expected = await digestFile(path);
  if (
    source &&
    (expected.size !== source.size || expected.sha256 !== source.sha256)
  )
    throw Error('Existing archive does not match its preflight fingerprint');
  const objects = [];
  let start;
  do {
    const page = await client.listObjects({
      ...bucket,
      fields: 'name,size,timeCreated,etag',
      start,
    });
    objects.push(...page.listObjects.objects);
    start = page.listObjects.nextStartWith;
  } while (start);
  const existing = objects.find((o) => o.name === objectName);
  if (!existing) {
    const total = objects.reduce((n, o) => n + o.size, 0);
    if (!Number.isSafeInteger(total) || total + expected.size > budget)
      throw Error('Remote backup capacity exceeded');
    await uploadArchive(client, bucket, path, objectName, expected);
  }
  const copy = await client.getObject({ ...bucket, objectName });
  const actual = await digest(copy.value);
  if (actual.size !== expected.size || actual.sha256 !== expected.sha256)
    throw Error('Remote backup checksum mismatch');
  return { actual, objects, objectName };
}

export async function publish(client, bucket, path, retentionDays, budget) {
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 365
  )
    throw Error('Invalid remote retention');
  const { actual, objects, objectName } = await sendAndVerify(
    client,
    bucket,
    path,
    budget,
  );
  const cutoff = Date.now() - retentionDays * 86400000;
  for (const o of objects) {
    if (
      o.name !== objectName &&
      o.name.startsWith(prefix) &&
      archivePattern.test(o.name.slice(prefix.length)) &&
      o.etag &&
      new Date(o.timeCreated).getTime() <= cutoff
    ) {
      await client.deleteObject({
        ...bucket,
        objectName: o.name,
        ifMatch: o.etag,
      });
    }
  }
  return actual;
}

// Replay is a separate path so it cannot reach local or remote retention.
export async function replayExisting(client, bucket, path, budget, source) {
  if (
    !Number.isSafeInteger(source?.size) ||
    source.size < 1 ||
    !/^[a-f0-9]{64}$/.test(source.sha256)
  )
    throw Error('Expected the archive byte count and SHA-256 from preflight');
  const lock = join(dirname(path), '.backup-lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    return (await sendAndVerify(client, bucket, path, budget, source)).actual;
  } finally {
    await rmdir(lock);
  }
}

async function main() {
  const [action, path, sizeOrDays, sha256] = process.argv.slice(2);
  // The SDK writes lifecycle messages to console.log. Keep stdout binary-clean for SSH downloads.
  if (action === 'download') console.log = console.error;
  const bucket = {
    namespaceName: process.env.CIBO_BACKUP_NAMESPACE,
    bucketName: process.env.CIBO_BACKUP_BUCKET,
  };
  if (
    !bucket.namespaceName ||
    !bucket.bucketName ||
    bucket.bucketName === process.env.S3_BUCKET
  )
    throw Error('Configure a dedicated backup bucket');
  const provider =
    await new InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
  const { client, close } = openObjectStorageClient(provider);
  try {
    if (action === 'publish') {
      const result = await publish(
        client,
        bucket,
        path,
        Number(sizeOrDays),
        Number(process.env.CIBO_REMOTE_BUDGET_BYTES || 4294967296),
      );
      console.log(JSON.stringify({ object: key(basename(path)), ...result }));
    } else if (action === 'replay-existing') {
      const result = await replayExisting(
        client,
        bucket,
        path,
        Number(process.env.CIBO_REMOTE_BUDGET_BYTES || 4294967296),
        { size: Number(sizeOrDays), sha256 },
      );
      console.log(JSON.stringify({ object: key(basename(path)), ...result }));
    } else if (action === 'download') {
      const response = await client.getObject({
        ...bucket,
        objectName: key(path),
      });
      await pipeline(response.value, process.stdout);
    } else throw Error('Expected publish, replay-existing, or download');
  } finally {
    close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error('OCI backup:', error.message);
    process.exitCode = 1;
  });
}
