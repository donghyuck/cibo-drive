import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { InstancePrincipalsAuthenticationDetailsProviderBuilder } from 'oci-common';
import { ObjectStorageClient } from 'oci-objectstorage';
import { digest, digestFile } from '../state.mjs';

const prefix = 'server/';
const archivePattern = /^cibo-\d{8}T\d{6}Z\.tar\.gz\.age$/;
function key(name) {
  if (!archivePattern.test(name)) throw Error('Invalid backup archive name');
  return prefix + name;
}

export async function publish(client, bucket, path, retentionDays, budget) {
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 365 ||
    !Number.isSafeInteger(budget) ||
    budget < 1
  )
    throw Error('Invalid remote retention or capacity');
  const objectName = key(basename(path));
  const expected = await digestFile(path);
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
    await client.putObject({
      ...bucket,
      objectName,
      ifNoneMatch: '*',
      contentLength: expected.size,
      putObjectBody: createReadStream(path),
      opcMeta: { sha256: expected.sha256 },
    });
  }
  const copy = await client.getObject({ ...bucket, objectName });
  const actual = await digest(copy.value);
  if (actual.size !== expected.size || actual.sha256 !== expected.sha256)
    throw Error('Remote backup checksum mismatch');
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

async function main() {
  const [action, path, days] = process.argv.slice(2);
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
  const client = new ObjectStorageClient({
    authenticationDetailsProvider: provider,
  });
  try {
    if (action === 'publish') {
      const result = await publish(
        client,
        bucket,
        path,
        Number(days),
        Number(process.env.CIBO_REMOTE_BUDGET_BYTES || 4294967296),
      );
      console.log(JSON.stringify({ object: key(basename(path)), ...result }));
    } else if (action === 'download') {
      const response = await client.getObject({
        ...bucket,
        objectName: key(path),
      });
      await pipeline(response.value, process.stdout);
    } else throw Error('Expected publish or download');
  } finally {
    client.close();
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
