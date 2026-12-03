import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { HttpError } from './drive-db.js';

export const documentTypeCode = /^[a-z][a-z0-9_]{0,63}$/;
export type CatalogTypeDefinition = {id:string; name:string; description:string; terms:string[]; active:boolean};
type Queryable = pg.Pool | pg.PoolClient;
const fields = 'doc_type_cd AS id,doc_type_nm AS name,doc_type_expln AS description,clsfc_term_list AS terms,use_yn AS active';

export function normalizeKeyword(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase();
}

export async function listCatalogTypes(db: Queryable): Promise<CatalogTypeDefinition[]> {
  const {rows} = await db.query<CatalogTypeDefinition>(`SELECT ${fields} FROM doc_type_def
    ORDER BY (doc_type_cd='unclassified'),doc_type_nm,doc_type_cd`);
  return rows;
}

function checkedText(value: unknown, max: number, label: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length>max || /[\u0000-\u001f\u007f]/u.test(value))
    throw new HttpError(400,`${label}을(를) 확인하세요.`);
  return value.trim().normalize('NFC');
}

export async function saveCatalogType(db: pg.Pool, input: Record<string,unknown>, id?: string) {
  if (id!==undefined && !documentTypeCode.test(id)) throw new HttpError(404,'자료 유형을 찾을 수 없습니다.');
  const name = checkedText(input.name,80,'유형명');
  const description = checkedText(input.description,500,'설명');
  if (!Array.isArray(input.terms) || input.terms.length>30 || typeof input.active!=='boolean')
    throw new HttpError(400,'분류 단어와 사용 상태를 확인하세요.');
  const terms = input.terms.map(value=>checkedText(value,80,'분류 단어'));
  if (new Set(terms.map(normalizeKeyword)).size!==terms.length)
    throw new HttpError(400,'중복된 분류 단어가 있습니다.');
  if (id==='unclassified' && (!input.active || terms.length))
    throw new HttpError(400,'미분류는 유지해야 하며 분류 단어를 지정할 수 없습니다.');
  const code = id ?? 'type_'+randomUUID().replaceAll('-','');
  try {
    const {rows:[row]} = id
      ? await db.query<CatalogTypeDefinition>(`UPDATE doc_type_def SET doc_type_nm=$2,doc_type_expln=$3,
          clsfc_term_list=$4,use_yn=$5 WHERE doc_type_cd=$1 RETURNING ${fields}`,[code,name,description,terms,input.active])
      : await db.query<CatalogTypeDefinition>(`INSERT INTO doc_type_def
          (doc_type_cd,doc_type_nm,doc_type_expln,clsfc_term_list,use_yn) VALUES($1,$2,$3,$4,$5) RETURNING ${fields}`,
          [code,name,description,terms,input.active]);
    if (!row) throw new HttpError(404,'자료 유형을 찾을 수 없습니다.');
    return row;
  } catch (error) {
    if ((error as {code?:string}).code==='23505') throw new HttpError(409,'같은 이름의 자료 유형이 있습니다.');
    throw error;
  }
}
