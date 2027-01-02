export const designPreview = process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true';
export function saved<T>(key:string, fallback:T):T {
  try { return JSON.parse(localStorage.getItem('cibo.ux.'+key) || 'null') ?? fallback; }
  catch { return fallback; }
}
export function save(key:string,value:unknown) { localStorage.setItem('cibo.ux.'+key,JSON.stringify(value)); }
export function sourceUrl(id:string) {return '/?read=1&file='+encodeURIComponent(id);}
