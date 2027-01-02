export type RecentDocument = {id:string; name:string; path:string[]; size?:number|null; registered_at?:string|null; hasThumbnail?:boolean; personalPreview?:'pdf'|'image'|'docx'|'text'|null};
export type AvailableRecentFile = {
  id:string; status:'available'; name:string; parent_id:string; location:string[]; ancestor_ids:string[];
  size:number|null; registered_at:string|null; hasThumbnail:boolean;
};
export type RecentFileState = AvailableRecentFile | {id:string; status:'deleted'|'unavailable'};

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

export function forgetRecentDocument(scope:string, id:string) {
  try {
    localStorage.setItem('cibo.recent.' + scope, JSON.stringify(recentDocuments(scope).filter(item=>item.id!==id)));
  } catch {}
}
