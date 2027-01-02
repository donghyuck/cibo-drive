import { core, input } from './rust-core.js';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { HttpError } from './drive-db.js';
import { extractWithFallback } from './document-text.js';

const formats = new Set([
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.hwpx',
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.log',
  '.epub',
]);
const images = new Set(['.png', '.jpg', '.jpeg']);
const mimeExtensions: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
};
export function attachmentFormat(name: string, type: string) {
  const ext = extname(name).toLowerCase() || mimeExtensions[type] || '';
  if (core) return {ext,kind:['unsupported','image','text'][input(core,ext).attachment()]};
  return {
    ext,
    kind: images.has(ext) ? 'image' : formats.has(ext) ? 'text' : 'unsupported',
  };
}
export async function attachmentContent(
  name: string,
  type: string,
  bytes: Buffer,
  start: number,
) {
  const { ext, kind } = attachmentFormat(name, type);
  if (!bytes.length) throw new HttpError(422, '첨부파일이 비어 있습니다.');
  if (kind === 'image') {
    const png = ext === '.png';
    if (
      start !== 0 ||
      bytes.length > 3 * 1024 * 1024 ||
      !bytes
        .subarray(0, png ? 8 : 3)
        .equals(Buffer.from(png ? '89504e470d0a1a0a' : 'ffd8ff', 'hex'))
    )
      throw new HttpError(
        415,
        '3 MiB 이하의 PNG 또는 JPEG 이미지만 읽을 수 있습니다.',
      );
    return {
      image: {
        type: 'image' as const,
        mimeType: png ? 'image/png' : 'image/jpeg',
        data: bytes.toString('base64'),
      },
    };
  }
  if (kind === 'unsupported')
    throw new HttpError(
      415,
      '첨부파일 형식이 지원되지 않습니다. 원본을 직접 확인하세요.',
    );
  const extension = ['.csv', '.tsv', '.json', '.xml', '.log'].includes(ext)
    ? '.txt'
    : ext;
  const result = await extractWithFallback(
    async () => Readable.from([bytes]),
    '',
    extension,
  );
  if (result.status === 'failed') throw new HttpError(422, result.reason);
  if (!result.segments.length)
    throw new HttpError(
      422,
      '추출할 텍스트가 없습니다. 스캔 문서는 원본 확인이 필요합니다.',
    );
  if (start >= result.segments.length)
    throw new HttpError(400, '첨부파일의 읽을 위치를 확인하세요.');
  let chars = 0;
  const sections = [];
  for (const { unit, start: from, end, text } of result.segments.slice(start)) {
    if (chars + text.length > 24000 || sections.length >= 100) break;
    sections.push({ unit, start: from, end, text });
    chars += text.length;
  }
  const next = start + sections.length;
  return { sections, nextStart: next < result.segments.length ? next : null };
}
