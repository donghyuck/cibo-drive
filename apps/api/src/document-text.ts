import { lookupIsbn } from './isbn-enrichment.js';
import { storageFor, type StorageSettings } from './object-storage.js';
import { materializeComparisonPassages } from './comparison-passages.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import type pg from 'pg';
import {configuredInference} from './model-settings.js';
import { type CatalogTopicModel } from './catalog-topic-model.js';
import { catalogNext } from './document-catalog.js';
import { transaction } from './drive-db.js';
import { disposeReplacedObject } from './drive-create.js';

import { rebuildPassages, splitPassages, type EmbeddedBibliography, type Segment } from './passages.js';

type Result =
  | { status: 'ready' | 'empty'; segments: Segment[] }
  | { status: 'failed'; reason: string; retryable?: boolean };

class ParserLimitError extends Error {}
const parser = fileURLToPath(
  new URL('../extraction/extract.py', import.meta.url),
);
const python =
  process.env.CIBO_EXTRACT_PYTHON ||
  fileURLToPath(new URL('../extraction/.venv/bin/python', import.meta.url));

async function parse<T>(
  stream: Readable,
  extension: string,
  ...options: string[]
): Promise<T> {
  const child = spawn(python, ['-I', parser, extension, ...options], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 30_000);
  try {
    const exit = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(signal === 'SIGXCPU' || signal === 'SIGKILL'
          ? new ParserLimitError('Parser resource limit') : new Error('Parser stopped'));
      });
    });
    const output = async () => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of child.stdout) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw new Error('Output too large');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    };
    const [result] = await Promise.all([
      output(),
      pipeline(stream, child.stdin),
      exit,
    ]);
    return JSON.parse(result) as T;
  } catch (error) {
    if (timedOut) throw new ParserLimitError('Parser timeout');
    throw error;
  } finally {
    clearTimeout(timer);
    stream.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

export async function extractWithFallback(
  read: (key: string) => Promise<Readable>,
  key: string,
  extension: string,
): Promise<Result> {
  async function attempt(...options: string[]): Promise<Result> {
    const stream = await read(key);
    try {
      return await parse<Result>(stream, extension, ...options);
    } catch (error) {
      return {
        status: 'failed',
        reason: error instanceof ParserLimitError
          ? '본문 추출 실행 제한을 초과했습니다.'
          : '추출기 실행에 실패했습니다. 다시 시도하세요.',
        retryable: true,
      };
    }
  }
  const original = await attempt();
  if (extension !== '.pdf' || original.status !== 'failed' || !original.retryable) return original;
  const fallback = await attempt('--pypdf');
  if (fallback.status === 'ready' || (fallback.status === 'failed' && !fallback.retryable))
    return fallback;
  return original;
}

// Keep the job lock until its result commits. Process loss releases the lock,
// leaving a pending row for the next worker. No lock is held on the original.
export async function extractNext(
  db: pg.Pool,
  read: (key: string, storageId: number, tx: pg.PoolClient) => Promise<Readable>,
) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } =
      await client.query(`SELECT t.artcl_idntfr AS id,a.artcl_nm AS name,a.storage_id,a.s3_objt_key AS key
      FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
      WHERE t.prcs_stts_cd='processing' AND a.del_grp_idntfr IS NULL
      ORDER BY t.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`);
    if (!job) return false;
    let result: Result;
    try {
      result = await extractWithFallback(key => read(key, job.storage_id, client), job.key, extname(job.name).toLowerCase());
    } catch {
      result = {
        status: 'failed',
        reason: '저장소에서 원본을 읽을 수 없습니다. 다시 시도하세요.',
      };
    }
    await client.query(
      `UPDATE doc_artcl_txt SET prcs_stts_cd=$2,src_sctn_list=$3::jsonb,fail_rsn=$4,srch_sctn_list=$5::jsonb,thmb_prcs_yn=false WHERE artcl_idntfr=$1`,
      [
        job.id,
        result.status,
        JSON.stringify(result.status === 'failed' ? [] : result.segments),
        result.status === 'failed' ? result.reason : null,
        JSON.stringify(
          result.status === 'ready' ? splitPassages(result.segments) : [],
        ),
      ],
    );
    return true;
  });
}
export async function thumbnailNext(
  db: pg.Pool,
  read: (key: string, storageId: number, tx: pg.PoolClient) => Promise<Readable>,
) {
  return transaction(db, async (client) => {
    const {
      rows: [job],
    } =
      await client.query(`SELECT t.artcl_idntfr AS id,a.artcl_nm AS name,a.storage_id,a.s3_objt_key AS key,
      left(t.src_sctn_list->0->>'text',180) AS excerpt FROM doc_artcl_txt t JOIN doc_artcl a USING(artcl_idntfr)
      WHERE NOT t.thmb_prcs_yn AND t.prcs_stts_cd<>'processing' AND a.del_grp_idntfr IS NULL
      ORDER BY t.artcl_idntfr LIMIT 1 FOR UPDATE OF t SKIP LOCKED`);
    if (!job) return false;
    let image: Buffer | null = null;
    const ext = extname(job.name).toLowerCase();
    if (['.pdf', '.epub', '.docx', '.pptx'].includes(ext)) {
      try {
        const result = await parse<{ image?: string }>(
          await read(job.key, job.storage_id, client),
          ext,
          '--thumbnail',
        );
        if (result.image) image = Buffer.from(result.image, 'base64');
      } catch {
        /* A cover is optional; keep the text excerpt and original. */
      }
    }
    await client.query(
      'UPDATE doc_artcl_txt SET thmb_prcs_yn=true,thmb_img=$2,thmb_cn=$3 WHERE artcl_idntfr=$1',
      [job.id, image, job.excerpt],
    );
    return true;
  });
}
export async function runExtraction(
  db: pg.Pool,
  settings: StorageSettings,
  { signal, ref = true }: { signal?: AbortSignal; ref?: boolean } = {},
) {
  async function read(key: string, storageId: number, tx: pg.PoolClient) {
    const { s3, bucket } = await storageFor(settings, storageId, tx);
    const object = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(30_000) },
    );
    if (!object.Body) throw new Error('Missing original');
    return object.Body as Readable;
  }
  let topicModel: CatalogTopicModel | undefined;
  let refreshAt=0;
  async function inference(){
    if(Date.now()>=refreshAt){
      refreshAt=Date.now()+5000;
      try{topicModel=await configuredInference(db,process.env)}
      catch{topicModel=undefined;console.error('Topic model configuration is invalid')}
    }
    return topicModel;
  }
  const jobs = [
    () => extractNext(db, read),
    () => rebuildPassages(db),
    async () => catalogNext(db,await inference(),signal, async (key,storageId,format,tx) => {
      const stream = await read(key,storageId,tx);
      const result = await parse<{bibliography?: EmbeddedBibliography}>(stream,'.'+format,'--bibliography');
      if (!result.bibliography) throw new Error('Bibliography extraction failed');
      return result.bibliography;
    },lookupIsbn),
    () => thumbnailNext(db, read),
    () =>
      disposeReplacedObject(db, async (key, storageId, tx) => {
        const { s3, bucket } = await storageFor(settings, storageId, tx);
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: AbortSignal.timeout(30_000),
        });
      }),
  ];
  while (!signal?.aborted) {
    let more = false;
    try {
      for (const job of jobs) {
        if (signal?.aborted) return;
        if (await job()) more = true;
      }
      if (!more && !signal?.aborted) {
        if (!signal?.aborted) await materializeComparisonPassages(db);
      }
    } catch {
      console.error('Document extraction queue unavailable');
    }
    try {
      await delay(more ? 0 : 3000, undefined, { signal, ref });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}

export async function readWbsRows(bytes:Buffer) {
  const result=await parse<{rows?:import('./wbs.js').SheetRow[]}>(Readable.from([bytes]),'.xlsx','--wbs');
  if(!result.rows) throw new Error('Workbook cannot be read');
  return result.rows;
}
