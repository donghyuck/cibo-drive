import { useEffect, useState } from 'react';
import type { FileSortKey } from './file-table';

export function useFileView(teamView: boolean, setRecentSorted: (value: boolean) => void) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('전체');
  const [descending, setDescending] = useState(false);
  const [grid, setGrid] = useState(() => {
    try {
      const savedView = localStorage.getItem('cibo-view');
      if (savedView==='grid' || savedView==='list') return savedView==='grid';
      return !window.matchMedia('(max-width: 760px)').matches;
    } catch { return true; }
  });
  const [sortKey, setSortKey] = useState<FileSortKey>('name');
  const [desktopList, setDesktopList] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(teamView ? '(min-width: 761px)' : '(min-width: 900px)');
    const update = () => setDesktopList(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, [teamView]);
  function setSort(key: FileSortKey) {
    setRecentSorted(true);
    setDescending(key === sortKey ? !descending : key === 'date' || key === 'size');
    setSortKey(key);
  }
  function chooseView(cards: boolean) {
    setGrid(cards);
    try {
      localStorage.setItem('cibo-view', cards ? 'grid' : 'list');
    } catch {}
  }
  return { query, setQuery, filter, setFilter, descending, setDescending, grid, setGrid, sortKey, setSortKey, desktopList, setSort, chooseView };
}
