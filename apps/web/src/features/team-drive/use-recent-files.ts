import { useEffect, useState } from 'react';
import { recentDocuments, type RecentFileState } from '../workspace/recent-documents';
import { api } from '../../shared/api/drive-api';

import type { Folder } from '../../folder';
import { designPreview } from '../../shared/preferences';
import { recentIds } from '@cibo/demo';
export function useRecentFiles(folder: Folder, revision: number, recent: boolean, active: boolean, recentScope?: string) {
  const [recentFormat, setRecentFormat] = useState('');
  const [recentSorted, setRecentSorted] = useState(false);
  const [recentState, setRecentState] = useState<{ key: string; files: Folder['entries']; error?: string }>();
  const recentKey = JSON.stringify([folder.current.id, revision, recentScope]);
  useEffect(() => {
    if (!recent || !active) {
      setRecentState(undefined);
      return;
    }
    const controller = new AbortController(),
      signal = controller.signal;
    const ids = designPreview ? recentIds() : recentScope ? recentDocuments(recentScope).map((x) => x.id) : [];
    async function readRecent() {
      if (!ids.length) return [];
      if (designPreview) return ids.flatMap((id) => folder.entries.filter((f) => f.id === id && !f.folder));
      const states: RecentFileState[] = await api('recent-files?' + new URLSearchParams({ ids: ids.join(',') }), { signal });
      return ids.flatMap((id) => {
        const f = states.find((x) => x.id === id);
        if (f?.status !== 'available' || !f.ancestor_ids.includes(folder.current.id)) return [];
        const entry = folder.entries.find((x) => x.id === f.id);
        return [{ ...entry, ...f, folder: false }];
      });
    }
    void readRecent()
      .then((files) => {
        if (!signal.aborted) setRecentState({ key: recentKey, files });
      })
      .catch((e) => {
        if (!signal.aborted) setRecentState({ key: recentKey, files: [], error: e.message });
      });
    return () => controller.abort();
  }, [active, recent, recentKey, folder, recentScope]);
  return { recentFormat, setRecentFormat, recentSorted, setRecentSorted, recentState, recentKey };
}
