let expectedTeam: number | null | undefined;
const sessionRoutes = new Set([
  'config',
  'login',
  'logout',
  'me',
  'teams/active',
]);

export function currentTeam(){return expectedTeam}

export function expectTeam(space: number | null) {
  expectedTeam = space;
}

export async function apiResponse(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (expectedTeam !== undefined && !sessionRoutes.has(path))
    headers.set('X-Cibo-Team', String(expectedTeam ?? 0));
  const res = await fetch('/api/' + path, {
    cache: 'no-store',
    ...init,
    headers,
  });
  if (!res.ok) {
    const body=await res.json().catch(()=>({}));
    throw Object.assign(new Error(body.error ?? '요청에 실패했습니다.'), {
      status:res.status, svnImpact:body.svnImpact,
    });
  }
  return res;
}
export async function api(path: string, init?: RequestInit) {
  if (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true') {
    const { previewApi } = await import('../design-preview/api');
    return previewApi(path, init);
  }
  const res = await apiResponse(path, init);
  return res.status === 204 ? null : res.json();
}
export function post(path: string, body: object) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function uploadFile(path: string, file: File, progress: (percentage?: number) => void) {
  if (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true')
    return api(path, {method:'POST', body:file});
  return new Promise<{id:string;immediatelySearchable?:boolean}>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/' + path);
    if (expectedTeam !== undefined) request.setRequestHeader('X-Cibo-Team', String(expectedTeam ?? 0));
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.responseType = 'json';
    request.upload.onprogress = event => progress(event.lengthComputable && event.total
      ? Math.floor(100 * event.loaded / event.total) : undefined);
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve(request.response);
      else reject(Object.assign(new Error(request.response?.error ?? '파일을 업로드하지 못했습니다.'), {status:request.status}));
    };
    request.onerror = () => reject(new Error('연결이 끊겼습니다. 업로드 목록을 확인한 뒤 다시 시도하세요.'));
    request.send(file);
  });
}

export function filePreviewUrl(id: string) {
  return '/?' + new URLSearchParams({file:id});
}
