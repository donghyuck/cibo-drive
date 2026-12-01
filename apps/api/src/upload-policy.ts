import express from 'express';
import type pg from 'pg';
import { HttpError } from './drive-db.js';

export const MiB = 1024 ** 2;
export const maxUploadMiB = 64;
export async function uploadLimit(db: pg.Pool | pg.PoolClient, space: number) {
  const {
    rows: [row],
  } = await db.query(
    'SELECT file_upld_lmt_mib FROM doc_space WHERE doc_space_idntfr=$1',
    [space],
  );
  if (!row) throw new HttpError(404, '문서 공간을 찾을 수 없습니다.');
  return row.file_upld_lmt_mib as number;
}
export function checkUploadSize(size: number, limitMiB: number) {
  if (size > limitMiB * MiB)
    throw new HttpError(
      413,
      `파일당 최대 ${limitMiB} MiB까지 업로드할 수 있습니다.`,
    );
}
export function uploadBody(db: pg.Pool): express.RequestHandler {
  return async (req, res, next) => {
    const item = res.locals.item;
    const limit = await uploadLimit(db, (item ?? res.locals.user).space_id);
    if (item) checkUploadSize(item.file_sz, limit);
    express.raw({ type: 'application/octet-stream', limit: limit * MiB })(
      req,
      res,
      (err) => {
        if (err?.status === 413)
          return next(
            new HttpError(
              413,
              `파일당 최대 ${limit} MiB까지 업로드할 수 있습니다.`,
            ),
          );
        next(err);
      },
    );
  };
}
