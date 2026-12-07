export type RecentDocument = {id:string; name:string; path:string[]};

export function recentDocuments(scope:string): RecentDocument[] {
  try { return JSON.parse(localStorage.getItem('cibo.recent.' + scope) ?? '[]'); }
  catch { return []; }
}

export function recordRecentDocument(scope:string, document:RecentDocument) {
  try {
    const previous = recentDocuments(scope).filter(item=>item.id!==document.id);
    localStorage.setItem('cibo.recent.' + scope, JSON.stringify([document, ...previous].slice(0,18)));
  } catch {}
}
