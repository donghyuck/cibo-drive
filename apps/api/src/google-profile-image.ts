const maxBytes = 128 * 1024;
const maxEntries = 64;
const maxCacheBytes = 2 * 1024 * 1024;
const maxConcurrent = 6;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

type Image = { bytes: Buffer; contentType: string };
const cache = new Map<string, { image: Image | null; expiry: number }>();
const requests = new Map<string, Promise<Image | null>>();

export function googleProfilePicture(value?: string | null) {
  if (!value || value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.endsWith('.googleusercontent.com')) return null;
  url.hash = '';
  return url.href;
}

async function fetchImage(url: string): Promise<Image | null> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3500) });
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (!response.ok || !imageTypes.has(contentType) ||
      Number(response.headers.get('content-length')) > maxBytes || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return length ? { bytes: Buffer.concat(chunks, length), contentType } : null;
}

export async function cachedGoogleProfileImage(value: string | null): Promise<Image | null> {
  const url = googleProfilePicture(value);
  if (!url) return null;
  const entry = cache.get(url);
  if (entry) {
    cache.delete(url);
    if (entry.expiry > Date.now()) {
      cache.set(url, entry);
      return entry.image;
    }
  }
  const pending = requests.get(url);
  if (pending) return pending;
  if (requests.size >= maxConcurrent) return null;

  const request = fetchImage(url).catch(() => null).then(image => {
    console.info(JSON.stringify({ event: 'note_avatar_fetch', success: image !== null }));
    cache.set(url, { image, expiry: Date.now() + (image ? 6 * 60 * 60_000 : 60_000) });
    let bytes = 0;
    const now = Date.now();
    for (const [key, entry] of cache) {
      if (entry.expiry <= now) cache.delete(key);
      else bytes += entry.image?.bytes.length ?? 0;
    }
    while (cache.size > maxEntries || bytes > maxCacheBytes) {
      const key = cache.keys().next().value!;
      bytes -= cache.get(key)?.image?.bytes.length ?? 0;
      cache.delete(key);
    }
    return image;
  }).finally(() => requests.delete(url));
  requests.set(url, request);
  return request;
}
