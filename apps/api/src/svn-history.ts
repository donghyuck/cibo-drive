import { SaxesParser, type SaxesTagNS } from 'saxes';
import { HttpError } from './drive-db.js';

const historyLimit = 20;
const byteLimit = 256 * 1024;
const svn = 'svn:';
const dav = 'DAV:';
type Revision = { revision: string; author: string; date: string; message: string };

export function svnAddress(value: string) {
  const address = new URL(value);
  if (
    address.protocol !== 'https:' || address.username || address.password ||
    /[?#\\\x00-\x20\x7f]/.test(value) ||
    !address.pathname.split('/').every((segment) => {
      const decoded = decodeURIComponent(segment);
      return !/[/\\%\x00-\x1f\x7f]/.test(decoded);
    })
  ) throw new Error('Invalid SVN address');
  return address;
}

function svnXml(xml: string, limit: number) {
  const stack: SaxesTagNS[] = [];
  const rows: Revision[] = [];
  let row: Revision | undefined;
  let value = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Unexpected SVN document type'); });
  parser.on('opentag', (tag) => {
    stack.push(tag);
    if (stack.length > 3) throw new Error('Unexpected SVN history shape');
    if (stack.length === 1 && (tag.uri !== svn || tag.local !== 'log-report'))
      throw new Error('Unexpected SVN response');
    if (stack.length === 2 && tag.uri === svn && tag.local === 'log-item')
      row = { revision: '', author: '', date: '', message: '' };
    if (stack.length === 3) value = '';
  });
  function append(text: string) {
    if (row && stack.length === 3 && value.length < 4096) value += text.slice(0, 4096 - value.length);
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', (tag) => {
    if (row && stack.length === 3) {
      if (tag.attributes.encoding?.value === 'base64') value = '';
      if (tag.uri === dav && tag.local === 'version-name') row.revision = value.trim();
      if (tag.uri === dav && tag.local === 'creator-displayname') row.author = value.slice(0, 256);
      if (tag.uri === svn && tag.local === 'date') row.date = value.slice(0, 40);
      if (tag.uri === dav && tag.local === 'comment') row.message = value;
    }
    if (row && stack.length === 2) {
      if (!/^[0-9]{1,19}$/.test(row.revision) || rows.length >= limit)
        throw new Error('Invalid SVN revision response');
      rows.push(row);
      row = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return rows;
}

export function requireSvnPath(address: URL, roots: URL[]) {
  if (!roots.some((root) => {
    const path = root.pathname.replace(/\/+$/, '');
    return root.origin === address.origin &&
      (address.pathname === path || address.pathname.startsWith(path + '/'));
  })) throw new HttpError(403, '관리자가 허용한 SVN 경로를 입력하세요.');
}

export function createSvnHistory(loadRoots: () => URL[] | Promise<URL[]>, request: typeof fetch = fetch) {
  let active = 0;
  return async (address: URL, username: string, password: string, test = false) => {
    requireSvnPath(address, await loadRoots());
    if (active >= 2) throw new HttpError(429, 'SVN 조회가 많습니다. 잠시 후 다시 시도하세요.');
    active++;
    const limit = test ? 1 : historyLimit;
    try {
      const response = await request(address, {
        method: 'REPORT',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          ...(username && { Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64') }),
          'Content-Type': 'text/xml; charset=utf-8',
        },
        body: '<S:log-report xmlns:S="svn:"><S:end-revision>0</S:end-revision>' +
          '<S:limit>' + limit + '</S:limit><S:strict-node-history/><S:path/></S:log-report>',
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403)
          throw new HttpError(422, 'SVN 계정, 비밀번호 및 경로의 읽기 권한을 확인하세요.');
        if (response.status === 404)
          throw new HttpError(422, 'SVN 저장소 경로를 찾을 수 없습니다.');
        throw new HttpError(502, '서버가 SVN 변경 이력 조회를 지원하는지 확인하세요.');
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Missing SVN response');
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let xml = '';
      let bytes = 0;
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          bytes += next.value.length;
          if (bytes > byteLimit) throw new HttpError(502, 'SVN 변경 이력의 응답 크기가 한도를 초과했습니다.');
          xml += decoder.decode(next.value, { stream: true });
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return svnXml(xml + decoder.decode(), limit);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new HttpError(504, 'SVN 서버의 응답 시간이 초과됐습니다.');
      throw new HttpError(502, 'SVN 서버에서 변경 이력을 읽을 수 없습니다. HTTPS 주소를 확인하세요.');
    } finally {
      active--;
    }
  };
}
