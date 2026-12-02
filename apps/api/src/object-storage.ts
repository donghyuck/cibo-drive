import { S3Client } from '@aws-sdk/client-s3';

export function objectStorage(env: NodeJS.ProcessEnv) {
  const {
    S3_ENDPOINT: endpoint,
    S3_BUCKET: bucket,
    S3_ACCESS_KEY_ID: accessKeyId,
    S3_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey)
    throw new Error('Configure S3 storage in .env');
  const s3 = new S3Client({
    endpoint,
    region: env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  return { s3, bucket };
}
