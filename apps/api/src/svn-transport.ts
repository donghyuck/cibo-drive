import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { HttpError } from './drive-db.js';

// Every connection, including a saved connection, uses a newly validated address.
const restricted = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) restricted.addSubnet(address, prefix);
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) restricted.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicSvnAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !restricted.check(address);
  return family === 6 && globalV6.check(address, 'ipv6') && !restricted.check(address, 'ipv6');
}

async function remoteAddress(hostname: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let results = [hostname];
  if (!isIP(hostname)) {
    const resolver = new Resolver({ timeout: 1500, tries: 1 });
    const cancel = () => resolver.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const answers = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
      signal.throwIfAborted();
      results = answers.flatMap((answer) => answer.status === 'fulfilled' ? answer.value : []);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  if (!results.length) throw new HttpError(422, 'SVN 서버 주소를 찾을 수 없습니다. 호스트 이름을 확인하세요.');
  if (!results.every(isPublicSvnAddress))
    throw new HttpError(422, 'Cibo Drive에서 외부 접속이 가능한 HTTPS SVN 서버 주소를 입력하세요.');
  return results[0];
}

export async function requestSvnHistory(
  url: URL,
  options: { method?: 'PROPFIND' | 'GET'; headers: Record<string, string>; body: string; signal: AbortSignal },
) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const destination = await remoteAddress(hostname, options.signal);
  return new Promise<Response>((resolve, reject) => {
    const upstream = request({
      protocol: 'https:',
      method: options.method ?? 'REPORT',
      hostname: destination,
      port: url.port || 443,
      path: url.pathname + url.search,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: true,
      checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
      agent: false,
      signal: options.signal,
      headers: { ...options.headers, Host: url.host, 'Content-Length': Buffer.byteLength(options.body) },
    }, (response) => {
      const status = response.statusCode ?? 502;
      if (status !== (options.method === 'PROPFIND' ? 207 : 200)) {
        response.destroy();
        resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
        return;
      }
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
        response.destroy();
        reject(new HttpError(502, 'SVN 서버가 지원하지 않는 압축 형식으로 응답했습니다.'));
        return;
      }
      resolve(new Response(Readable.toWeb(response,{strategy:{highWaterMark:262144,size:chunk=>chunk.byteLength}}) as ReadableStream<Uint8Array>, { status, headers:{...(response.headers['content-length']?{'content-length':response.headers['content-length']}:{}),...(response.headers.etag?{etag:response.headers.etag}:{}),...(typeof response.headers['x-next-page']==='string'?{'x-next-page':response.headers['x-next-page']}:{})} }));
    });
    upstream.once('error', reject);
    upstream.end(options.body);
  });
}
