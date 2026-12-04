import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { z } from 'zod';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { storageFor, type StorageTarget } from './object-storage.js';
import {
  credentialContext,
  sealSecret,
  storageTarget,
  type Coordinates,
} from '../../../scripts/recovery/storage.mjs';

const naverRegions: Record<string, string> = {
  'kr-standard': 'kr.object.ncloudstorage.com',
  'us-standard': 'us.object.ncloudstorage.com',
  'sg-standard': 'sg.object.ncloudstorage.com',
  'jp-standard': 'jp.object.ncpstorage.com',
  'de-standard': 'de.object.ncloudstorage.com',
};
const keys = z.object({
  accessKeyId: z.string().trim().min(1).max(512),
  secretAccessKey: z.string().min(1).max(2048),
});
const displayNameSchema = z.string().min(1).max(100);
const registration = keys.extend({
  provider: z.enum(['oci', 'naver']),
  region: z.string().trim().toLowerCase().max(64),
  namespace: z.string().trim().toLowerCase().max(64).optional(),
  bucket: z.string().trim().min(1).max(255),
  displayName: displayNameSchema,
});
function coordinates(input: z.infer<typeof registration>): Coordinates {
  const { region, bucket, provider, namespace } = input;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket))
    throw new HttpError(400, '버킷 이름을 확인하세요.');
  let host: string;
  if (provider === 'naver') {
    if (!Object.hasOwn(naverRegions, region))
      throw new HttpError(400, 'NAVER Cloud 리전을 확인하세요.');
    host = naverRegions[region];
  } else {
    if (
      !namespace ||
      !/^[a-z0-9-]+$/.test(namespace) ||
      !/^[a-z]{2}-[a-z0-9-]+-[0-9]+$/.test(region)
    )
      throw new HttpError(400, 'OCI 리전과 네임스페이스를 확인하세요.');
    host =
      namespace + '.compat.objectstorage.' + region + '.oci.customer-oci.com';
  }
  return { region, bucket, endpoint: 'https://' + host };
}

function physicalAddress(endpoint: string, bucket: string) {
  return (
    new URL(endpoint).origin.replace(
      /\.oci\.customer-oci\.com$/,
      '.oraclecloud.com',
    ) +
    '/' +
    bucket
  );
}
function environmentCoordinates(env: NodeJS.ProcessEnv, id: number) {
  const prefix = id === 1 ? 'S3_' : 'CIBO_STORAGE_' + id + '_S3_';
  const endpoint = env[prefix + 'ENDPOINT'],
    bucket = env[prefix + 'BUCKET'];
  return endpoint && bucket
    ? { endpoint, bucket, region: env[prefix + 'REGION'] || 'us-east-1' }
    : null;
}
export function requireMasterKey(env: NodeJS.ProcessEnv) {
  if (!/^[0-9a-f]{64}$/i.test(env.CIBO_STORAGE_MASTER_KEY ?? ''))
    throw new HttpError(503, '서버에 자격증명 암호화 키를 설정하세요.');
}

async function testBucket({ s3, bucket }: StorageTarget) {
  const request = () => ({ abortSignal: AbortSignal.timeout(8000) });
  const Key = randomUUID(),
    body = randomBytes(32);
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }), request());
    const { VersionId } = await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key, Body: body }),
      request(),
    );
    try {
      const result = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key, Range: 'bytes=0-7' }),
        request(),
      );
      if (!result.Body || result.ContentLength !== 8) {
        (result.Body as { destroy?: () => void } | undefined)?.destroy?.();
        throw Error('Range');
      }
      if (
        !Buffer.from(await result.Body.transformToByteArray()).equals(
          body.subarray(0, 8),
        )
      )
        throw Error('Readback');
    } finally {
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key, VersionId }),
        request(),
      );
    }
  } catch {
    throw new HttpError(
      422,
      '연결 시험에 실패했습니다. 리전·버킷·키와 읽기·쓰기·삭제 권한을 확인하세요.',
    );
  }
}

function assertAvailableName(
  rows: { storage_id: number; display_name: string }[],
  name: string,
  exceptId?: number,
) {
  const normalized = name.normalize('NFC').toLowerCase();
  if (
    rows.some(
      (row) =>
        row.storage_id !== exceptId &&
        row.display_name.normalize('NFC').toLowerCase() === normalized,
    )
  )
    throw new HttpError(409, '사용 중인 저장소 이름입니다.');
}

export async function storageRoots(db: pg.Pool, space: number) {
  return (
    await db.query(
      `SELECT a.artcl_idntfr AS id,a.storage_id AS "storageId",s.display_name AS name,a.artcl_nm AS "folderName",
      coalesce(s.provider,CASE WHEN s.storage_id=1 THEN 'oci' END) AS provider
    FROM doc_artcl a JOIN object_storage s USING(storage_id)
    WHERE a.doc_space_idntfr=$1 AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
    ORDER BY a.storage_id`,
      [space],
    )
  ).rows;
}

export function storageAdmin(settings: Settings) {
  const router = Router(),
    db = settings.db,
    env = settings.serverEnv ?? process.env;
  const makeTarget = settings.makeStorageTarget ?? storageTarget;
  router.get('/', async (_req, res) => {
    const { rows } =
      await db.query(`SELECT storage_id AS id, display_name AS name,provider,region,bucket,
      connection_state AS state,tested_at AS "testedAt",writes_paused AS "writesPaused" FROM object_storage ORDER BY storage_id`);
    res.json(
      rows.map((row) => {
        const coord = environmentCoordinates(env, row.id);
        return {
          ...row,
          provider: row.provider ?? (row.id === 1 ? 'oci' : null),
          region: row.region ?? coord?.region ?? null,
          bucket: row.bucket ?? coord?.bucket ?? null,
        };
      }),
    );
  });
  router.use((_req, _res, next) => {
    if (env.CIBO_STORAGE_BINDING_MODE === 'recovery')
      throw new HttpError(
        409,
        '복원용 버킷 매핑 중에는 연결 설정을 변경할 수 없습니다.',
      );
    next();
  });
  router.post('/', async (req, res) => {
    const parsed = registration.safeParse(req.body);
    if (!parsed.success)
      throw new HttpError(
        400,
        '표시 이름, 저장소 정보와 인증 키를 확인하세요.',
      );
    requireMasterKey(env);
    const input = parsed.data,
      coord = coordinates(input),
      displayName = nameOf(input.displayName);
    const physical = physicalAddress(coord.endpoint, coord.bucket);
    const id = await transaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(73041, 30)');
      const { rows } = await tx.query(
        'SELECT storage_id,endpoint,bucket,display_name FROM object_storage',
      );
      if (
        rows.some((row) => {
          const target = row.endpoint
            ? row
            : environmentCoordinates(env, row.storage_id);
          return (
            target &&
            physicalAddress(target.endpoint, target.bucket) === physical
          );
        })
      )
        throw new HttpError(409, '이미 등록한 버킷입니다.');
      assertAvailableName(rows, displayName);
      const {
        rows: [row],
      } = await tx.query(
        `INSERT INTO object_storage(display_name,provider,region,endpoint,bucket,connection_state)
        VALUES($1,$2,$3,$4,$5,'registered') RETURNING storage_id`,
        [
          displayName,
          input.provider,
          coord.region,
          coord.endpoint,
          coord.bucket,
        ],
      );
      const sealed = sealSecret(
        env,
        credentialContext({ ...coord, ...row }),
        keys.parse(input),
      );
      await tx.query(
        'UPDATE object_storage SET sealed_credentials=$2 WHERE storage_id=$1',
        [row.storage_id, sealed],
      );
      return row.storage_id;
    });
    res.status(201).json({ id });
  });
  router.param('id', (req, _res, next, value) => {
    if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 2147483647)
      return next(new HttpError(400, '저장소 ID를 확인하세요.'));
    next();
  });
  router.post('/:id/name', async (req, res) => {
    const parsed = displayNameSchema.safeParse(req.body?.displayName);
    if (!parsed.success) throw new HttpError(400, '저장소 이름을 확인하세요.');
    const name = nameOf(parsed.data);
    const id = Number(req.params.id);
    await transaction(db, async (tx) => {
      // Coordinate name uniqueness with concurrent registrations and other renames.
      await tx.query('SELECT pg_advisory_xact_lock(73041, 30)');
      const { rows } = await tx.query(
        'SELECT storage_id,display_name FROM object_storage',
      );
      if (!rows.some((row) => row.storage_id === id))
        throw new HttpError(404, '저장소를 찾을 수 없습니다.');
      assertAvailableName(rows, name, id);
      await tx.query(
        'UPDATE object_storage SET display_name=$2 WHERE storage_id=$1',
        [id, name],
      );
      await tx.query(
        'UPDATE doc_artcl SET artcl_nm=$2 WHERE storage_id=$1 AND up_artcl_idntfr IS NULL',
        [id, name],
      );
    });
    res.json({ id, name });
  });
  router.post('/:id/write-state', async (req, res) => {
    const paused = req.body?.paused;
    if (typeof paused !== 'boolean')
      throw new HttpError(400, '저장소 쓰기 상태를 확인하세요.');
    const { rowCount } = await db.query(
      `UPDATE object_storage SET writes_paused=$2,
        write_generation=write_generation+CASE WHEN writes_paused<>$2 THEN 1 ELSE 0 END
        WHERE storage_id=$1 AND (storage_id=1 OR connection_state='active')`,
      [Number(req.params.id), paused],
    );
    if (!rowCount) throw new HttpError(404, '활성 저장소를 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  for (const action of ['test', 'credentials', 'activate'] as const) {
    router.post('/:id/' + action, async (req, res) => {
      const id = Number(req.params.id);
      const ok = await transaction(db, async (tx) => {
        const {
          rows: [row],
        } = await tx.query(
          'SELECT * FROM object_storage WHERE storage_id=$1 FOR UPDATE',
          [id],
        );
        if (!row) throw new HttpError(404, '저장소를 찾을 수 없습니다.');
        if (action === 'activate') {
          if (id === 1 || row.connection_state === 'active') return true;
          if (row.connection_state !== 'verified')
            throw new HttpError(409, '연결 시험을 먼저 통과해야 합니다.');
          await tx.query(
            `INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm)
            VALUES(1,$1,$2)`,
            [id, row.display_name],
          );
          await tx.query(
            "UPDATE object_storage SET connection_state='active' WHERE storage_id=$1",
            [id],
          );
          return true;
        }
        if (action === 'credentials') {
          requireMasterKey(env);
          const result = keys.safeParse(req.body);
          if (!result.success)
            throw new HttpError(400, '새 인증 키를 확인하세요.');
          const coords = row.endpoint ? row : environmentCoordinates(env, id);
          if (!coords)
            throw new HttpError(409, '저장소의 기존 연결 설정이 없습니다.');
          const target = makeTarget(coords, result.data);
          try {
            await testBucket(target);
          } finally {
            target.s3.destroy();
          }
          const sealed = sealSecret(
            env,
            credentialContext({ ...coords, storage_id: id }),
            result.data,
          );
          await tx.query(
            `UPDATE object_storage SET sealed_credentials=$2,endpoint=$3,bucket=$4,region=$5,
            tested_at=now(),connection_state=CASE WHEN connection_state IN ('registered','environment') AND storage_id<>1 THEN 'verified' ELSE connection_state END WHERE storage_id=$1`,
            [id, sealed, coords.endpoint, coords.bucket, coords.region],
          );
          return true;
        }
        try {
          await testBucket(await storageFor(settings, id, tx));
        } catch {
          await tx.query(
            `UPDATE object_storage SET tested_at=NULL,connection_state=CASE WHEN connection_state='verified'
            THEN 'registered' ELSE connection_state END WHERE storage_id=$1`,
            [id],
          );
          return false;
        }
        await tx.query(
          `UPDATE object_storage SET tested_at=now(),connection_state=CASE WHEN connection_state IN ('registered','environment') AND storage_id<>1
          THEN 'verified' ELSE connection_state END WHERE storage_id=$1`,
          [id],
        );
        return true;
      });
      if (!ok)
        throw new HttpError(
          422,
          '연결 시험에 실패했습니다. 버킷과 자격증명, 권한을 확인하세요.',
        );
      res.json({ id });
    });
  }
  return router;
}
