import { randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  paginateListBuckets,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { z } from 'zod';
import type pg from 'pg';
import type { Settings } from './drive.js';
import { HttpError, nameOf, transaction } from './drive-db.js';
import { storageFor, type StorageTarget } from './object-storage.js';
import {
  credentialContext,
  legacyStorageId,
  openSecret,
  sealSecret,
  storageTarget,
} from '../../../scripts/recovery/storage.mjs';


// A registered subpath is never a general team root. Only this adapter resolves it.
const sharedSamples=z.array(z.object({
 id:z.uuid(),name:z.string().regex(/^[\p{L}\p{N}_ ().-]{1,90}\.txt$/iu),
 text:z.string().min(1).refine(t=>!!t.trim()&&!t.includes('\0')&&Buffer.byteLength(t)<=16384)
}).strict()).max(10);
type SharedSamples=z.infer<typeof sharedSamples>;
async function atlasBinding(tx:pg.Pool|pg.PoolClient,lock=false){
  return (await tx.query(`SELECT d.id,d.display_name AS name,d.prefix,d.principal,s.storage_id,s.display_name AS source,
    s.writes_paused,s.owner_space_idntfr FROM reviewer_drive d JOIN object_storage s USING(storage_id)
    WHERE s.provider='naver' AND s.connection_state='active' AND d.principal='atlas-review'
    AND d.prefix='reviewer/atlas/' AND s.storage_id=2 `+(lock?'FOR UPDATE OF d FOR SHARE OF s':''))).rows[0];
}
async function atlasLibrary(settings:Settings,edit?:(files:SharedSamples)=>void){
  const env=settings.serverEnv??process.env;
  if(env.CIBO_STORAGE_BINDING_MODE==='recovery')throw new HttpError(409,'복구 중입니다.');
  return transaction(settings.db,async tx=>{
    const row=await atlasBinding(tx,!!edit);
    if(!row||edit&&row.writes_paused)throw new HttpError(409,'Atlas Demo 저장소를 사용할 수 없습니다.');
    const {s3,bucket:Bucket}=await storageFor(settings,row.storage_id,tx);
    const Key='reviewer/atlas/shared/'+z.uuid().parse(row.id)+'/documents.bin';
    const options=()=>({abortSignal:AbortSignal.timeout(8000)});
    const read=async()=>{
      const data=await s3.send(new GetObjectCommand({Bucket,Key}),options());
      if(!data.Body||!data.ContentLength||data.ContentLength>1600000)throw new Error('Invalid Atlas library');
      return sharedSamples.parse(JSON.parse(z.string().parse(openSecret(env,Key,await data.Body.transformToString()))));
    };
    let files:SharedSamples;
    try{files=await read()}catch(e){
      if(!(e instanceof Error && e.name==='NoSuchKey'))throw new HttpError(503,'Atlas Demo 자료를 읽을 수 없습니다.');
      files=[];
    }
    if(edit){
      edit(files);
      sharedSamples.parse(files);
      const Body=sealSecret(env,Key,JSON.stringify(files));
      await s3.send(new PutObjectCommand({Bucket,Key,Body,ContentType:'application/octet-stream'}),options());
      if(JSON.stringify(await read())!==JSON.stringify(files))throw new HttpError(503,'저장 결과를 확인할 수 없습니다.');
    }
    return files;
  });
}
export function reviewerLibrary(settings:Settings){
  return async()=>atlasLibrary(settings);
}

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
const connection = keys.extend({
  provider: z.enum(['oci', 'naver']),
  region: z.string().trim().toLowerCase().max(64),
  namespace: z.string().trim().toLowerCase().max(64).optional(),
});
const registration = connection.extend({
  bucket: z.string().trim().min(1).max(255),
  displayName: displayNameSchema,
});
function connectionCoordinates(input: z.infer<typeof connection>) {
  const { region, provider, namespace } = input;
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
  return { region, endpoint: 'https://' + host };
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

export async function storageRoots(db: pg.Pool, space: number, ai=false, actor?:string) {
  return (
    await db.query(
      `SELECT a.artcl_idntfr AS id,a.storage_id AS "storageId",s.display_name AS name,a.artcl_nm AS "folderName",
      coalesce(s.provider,CASE WHEN s.storage_id=1 THEN 'oci' END) AS provider,s.writes_paused AS "writesPaused"
      ${actor ? `,jsonb_build_object('read',drive_root_allowed($2,$1,a.storage_id,'read'),
        'create',drive_root_allowed($2,$1,a.storage_id,'create'),'update',drive_root_allowed($2,$1,a.storage_id,'update'),
        'delete',drive_root_allowed($2,$1,a.storage_id,'delete')) AS permissions` : ''}
    FROM doc_artcl a JOIN object_storage s USING(storage_id)
    WHERE a.doc_space_idntfr=$1 AND s.owner_space_idntfr=$1
      AND a.up_artcl_idntfr IS NULL AND a.del_grp_idntfr IS NULL
    ${ai?"AND ai_allowed($1,a.artcl_idntfr,'read')":''}
    ORDER BY a.storage_id`,
      actor ? [space,actor] : [space],
    )
  ).rows;
}

type TeamStorageAccess = {
  spaceId: number;
  lockMembership(tx: pg.PoolClient): Promise<void>;
};

export function storageAdmin(
  settings: Settings,
  authorizeTeam?: (req: Request, res: Response) => TeamStorageAccess,
) {
  const router = Router(),
    db = settings.db,
    env = settings.serverEnv ?? process.env;
  const makeTarget = settings.makeStorageTarget ?? storageTarget;
  const recovery = env.CIBO_STORAGE_BINDING_MODE === 'recovery';
  const team = (res: Response) =>
    res.locals.storageTeam as TeamStorageAccess | undefined;
  if (authorizeTeam)
    router.use((req, res, next) => {
      res.locals.storageTeam = authorizeTeam(req, res);
      next();
    });
  function write<T>(
    res: Response,
    operation: (tx: pg.PoolClient) => Promise<T>,
  ) {
    return transaction(db, async (tx) => {
      await team(res)?.lockMembership(tx);
      return operation(tx);
    });
  }
  async function lockStore(tx: pg.PoolClient, res: Response, id: number) {
    const {
      rows: [row],
    } = await tx.query(
      `SELECT * FROM object_storage
       WHERE storage_id=$1 AND ($2::integer IS NULL OR (owner_space_idntfr=$2 AND team_managed)) FOR UPDATE`,
      [id, team(res)?.spaceId ?? null],
    );
    if (!row) throw new HttpError(404, '저장소를 찾을 수 없습니다.');
    return row;
  }

  const canManageAtlas=(res:Response)=>res.locals.user?.service_role==='admin'&&res.locals.user?.status==='active';
  router.use('/atlas',async(_req,res,next)=>{
    if(!canManageAtlas(res))throw new HttpError(403,'서비스 관리자 권한이 필요합니다.');
    const row=await atlasBinding(db);
    if(!row||team(res)&&row.owner_space_idntfr!==team(res)?.spaceId)throw new HttpError(404,'등록된 경로가 없습니다.');
    res.set('Cache-Control','private, no-store');
    next();
  });
  router.get('/atlas',async(_req,res)=>{res.json(await atlasLibrary(settings))});
  router.post('/atlas/add',async(req,res)=>{
    const item=sharedSamples.element.safeParse({...req.body,id:randomUUID()});
    if(!item.success)throw new HttpError(400,'16KB 이하의 UTF-8 TXT 샘플을 선택하세요.');
    res.json(await atlasLibrary(settings,files=>{
      if(files.length>=10||files.some(f=>f.name===item.data.name))throw new HttpError(409,'파일 이름이 중복되거나 10개 한도에 도달했습니다.');
      files.push(item.data);
    }));
  });
  router.post('/atlas/remove',async(req,res)=>{
    const id=z.uuid().safeParse(req.body?.id);
    if(!id.success)throw new HttpError(400,'잘못된 파일입니다.');
    res.json(await atlasLibrary(settings,files=>{
      const index=files.findIndex(f=>f.id===id.data);
      if(index<0)throw new HttpError(404,'자료를 찾을 수 없습니다.');
      files.splice(index,1);
    }));
  });
  router.get('/', async (_req, res) => {
    const { rows } = await db.query(
      `SELECT storage_id AS id, display_name AS name,provider,region,bucket,owner_space_idntfr AS "ownerSpaceId",
      connection_state AS state,tested_at AS "testedAt",writes_paused AS "writesPaused",
      sealed_credentials IS NOT NULL AS managed FROM object_storage
      WHERE ($1::integer IS NULL OR (owner_space_idntfr=$1 AND team_managed)) ORDER BY storage_id`,
      [team(res)?.spaceId ?? null],
    );
    if(canManageAtlas(res)&&!recovery){
      const d=await atlasBinding(db);
      if(d&&(!team(res)||d.owner_space_idntfr===team(res)?.spaceId))rows.push({
        id:d.id,name:d.name,provider:'naver',atlas:true,prefix:d.prefix,principal:d.principal,
        source:d.source,writesPaused:d.writes_paused,managed:true,state:'active'
      });
    }
    res.json(
      rows.map(({ managed, ...row }) => {
        const coord = environmentCoordinates(env, row.id);
        return {
          ...row,
          provider: row.provider ?? (row.id === legacyStorageId ? 'oci' : null),
          region: (!recovery ? row.region : null) ?? coord?.region ?? null,
          bucket: (!recovery ? row.bucket : null) ?? coord?.bucket ?? null,
          configurationSource: recovery
            ? 'recovery'
            : managed
              ? 'database'
              : 'environment',
          canImportEnvironment:
            !team(res) &&
            row.id === legacyStorageId &&
            !recovery &&
            !managed &&
            (!row.provider || row.provider === 'oci') &&
            Boolean(coord),
        };
      }),
    );
  });
  router.use((_req, _res, next) => {
    if (recovery)
      throw new HttpError(
        409,
        '복원용 버킷 매핑 중에는 연결 설정을 변경할 수 없습니다.',
      );
    next();
  });
  router.post('/buckets', async (req, res) => {
    const parsed = connection.safeParse(req.body);
    if (!parsed.success)
      throw new HttpError(400, '리전과 인증 키 등 연결 정보를 확인하세요.');
    // The account-level paginator uses only the provider endpoint and credentials.
    const { s3 } = makeTarget(
      { ...connectionCoordinates(parsed.data), bucket: '' },
      keys.parse(parsed.data),
    );
    try {
      const buckets = new Set<string>();
      const signal = AbortSignal.timeout(8000);
      for await (const page of paginateListBuckets(
        { client: s3 },
        {},
        { abortSignal: signal },
      )) {
        for (const bucket of page.Buckets ?? [])
          if (bucket.Name) buckets.add(bucket.Name);
      }
      res.json({ buckets: [...buckets].sort() });
    } catch {
      throw new HttpError(
        422,
        '버킷 목록을 불러오지 못했습니다. 버킷 이름을 직접 입력할 수 있습니다.',
      );
    } finally {
      s3.destroy();
    }
  });
  router.post('/', async (req, res) => {
    const parsed = registration.safeParse(req.body);
    if (!parsed.success)
      throw new HttpError(
        400,
        '표시 이름, 저장소 정보와 인증 키를 확인하세요.',
      );
    requireMasterKey(env);
    const input = parsed.data;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input.bucket))
      throw new HttpError(400, '버킷 이름을 확인하세요.');
    const coord = { ...connectionCoordinates(input), bucket: input.bucket },
      displayName = nameOf(input.displayName);
    const physical = physicalAddress(coord.endpoint, coord.bucket);
    const access = team(res);
    const ownerSpaceId = access?.spaceId ?? 1;
    const credentials = keys.parse(input);
    async function assertAvailable(connection: pg.Pool | pg.PoolClient) {
      const { rows } = await connection.query(
        'SELECT storage_id,endpoint,bucket,display_name,owner_space_idntfr,team_managed FROM object_storage',
      );
      const duplicate = rows.find((row) => {
        const target = row.endpoint
          ? row
          : environmentCoordinates(env, row.storage_id);
        return (
          target && physicalAddress(target.endpoint, target.bucket) === physical
        );
      });
      if (duplicate)
        throw new HttpError(
          409,
          access && (duplicate.owner_space_idntfr !== ownerSpaceId || !duplicate.team_managed)
            ? '이 버킷을 연결할 수 없습니다.'
            : '이미 등록한 버킷입니다.',
        );
      assertAvailableName(
        rows.filter((row) => row.owner_space_idntfr === ownerSpaceId),
        displayName,
      );
    }
    if (access) {
      // Check the requested bucket before reserving an address shared across teams.
      await assertAvailable(db);
      const target = makeTarget(coord, credentials);
      try {
        await testBucket(target);
      } finally {
        target.s3.destroy();
      }
    }
    const id = await write(res, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(73041, 30)');
      await assertAvailable(tx);
      const {
        rows: [row],
      } = await tx.query(
        `INSERT INTO object_storage(display_name,provider,region,endpoint,bucket,connection_state,owner_space_idntfr,team_managed)
        VALUES($1,$2,$3,$4,$5,'registered',$6,$7) RETURNING storage_id`,
        [
          displayName,
          input.provider,
          coord.region,
          coord.endpoint,
          coord.bucket,
          ownerSpaceId,
          Boolean(access),
        ],
      );
      const sealed = sealSecret(
        env,
        credentialContext({ ...coord, ...row }),
        credentials,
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
    await write(res, async (tx) => {
      // Coordinate name uniqueness with concurrent registrations and other renames.
      await tx.query('SELECT pg_advisory_xact_lock(73041, 30)');
      const store = await lockStore(tx, res, id);
      const { rows } = await tx.query(
        'SELECT storage_id,display_name FROM object_storage WHERE owner_space_idntfr=$1',
        [store.owner_space_idntfr],
      );
      assertAvailableName(rows, name, id);
      await tx.query(
        'UPDATE object_storage SET display_name=$2 WHERE storage_id=$1',
        [id, name],
      );
      await tx.query(
        'UPDATE doc_artcl SET artcl_nm=$2 WHERE storage_id=$1 AND up_artcl_idntfr IS NULL AND doc_space_idntfr=$3',
        [id, name, store.owner_space_idntfr],
      );
    });
    res.json({ id, name });
  });
  router.post('/:id/write-state', async (req, res) => {
    const paused = req.body?.paused;
    if (typeof paused !== 'boolean')
      throw new HttpError(400, '저장소 쓰기 상태를 확인하세요.');
    const { rowCount } = await write(res, (tx) =>
      tx.query(
        `UPDATE object_storage SET writes_paused=$2,
        write_generation=write_generation+CASE WHEN writes_paused<>$2 THEN 1 ELSE 0 END
        WHERE storage_id=$1 AND (storage_id=1 OR connection_state='active')
          AND ($3::integer IS NULL OR (owner_space_idntfr=$3 AND team_managed))`,
        [Number(req.params.id), paused, team(res)?.spaceId ?? null],
      ),
    );
    if (!rowCount) throw new HttpError(404, '활성 저장소를 찾을 수 없습니다.');
    res.sendStatus(204);
  });
  for (const action of [
    'test',
    'credentials',
    'activate',
    'import-environment',
  ] as const) {
    router.post('/:id/' + action, async (req, res) => {
      const id = Number(req.params.id);
      if (team(res) && action === 'import-environment')
        throw new HttpError(
          403,
          '서버의 기존 연결 설정은 서비스 운영자가 전환할 수 있습니다.',
        );
      const ok = await write(res, async (tx) => {
        const row = await lockStore(tx, res, id);
        if (action === 'activate') {
          if (id === 1 || row.connection_state === 'active') return true;
          if (row.connection_state !== 'verified')
            throw new HttpError(409, '연결 시험을 먼저 통과해야 합니다.');
          await tx.query(
            `INSERT INTO doc_artcl(doc_space_idntfr,storage_id,artcl_nm)
            VALUES($1,$2,$3)`,
            [row.owner_space_idntfr, id, row.display_name],
          );
          await tx.query(
            "UPDATE object_storage SET connection_state='active' WHERE storage_id=$1",
            [id],
          );
          return true;
        }
        if (action === 'credentials' || action === 'import-environment') {
          const importing = action === 'import-environment';
          if (
            importing &&
            (id !== legacyStorageId || (row.provider && row.provider !== 'oci'))
          )
            throw new HttpError(
              409,
              '기존 OCI 기본 저장소만 전환할 수 있습니다.',
            );
          // A retry or a concurrent key rotation must never replace a saved key.
          if (importing && row.sealed_credentials) return true;
          requireMasterKey(env);
          let credentials;
          if (importing) {
            const accessKeyId = env.S3_ACCESS_KEY_ID;
            const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
            if (!accessKeyId || !secretAccessKey)
              throw new HttpError(
                409,
                '서버의 기존 OCI 인증 키가 설정되어 있지 않습니다.',
              );
            credentials = { accessKeyId, secretAccessKey };
          } else {
            const result = keys.safeParse(req.body);
            if (!result.success)
              throw new HttpError(400, '새 인증 키를 확인하세요.');
            credentials = result.data;
          }
          const coords =
            !importing && row.endpoint ? row : environmentCoordinates(env, id);
          if (!coords)
            throw new HttpError(409, '저장소의 기존 연결 설정이 없습니다.');
          const target = makeTarget(coords, { ...credentials });
          try {
            await testBucket(target);
          } finally {
            target.s3.destroy();
          }
          const sealed = sealSecret(
            env,
            credentialContext({ ...coords, storage_id: id }),
            credentials,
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
