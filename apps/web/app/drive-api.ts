let expectedTeam: number | null | undefined;
const sessionRoutes = new Set([
  'config',
  'login',
  'logout',
  'me',
  'teams/active',
]);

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
  if (!res.ok)
    throw Object.assign(
      new Error(
        (await res.json().catch(() => ({}))).error ?? '요청에 실패했습니다.',
      ),
      { status: res.status },
    );
  return res;
}
export async function api(path: string, init?: RequestInit) {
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
