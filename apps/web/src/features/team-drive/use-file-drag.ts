import { useRef, useState, type DragEvent } from 'react';
import { type DriveItem } from './entry-tools';
import { type MoveRequest } from './move-confirmation';

import type { Folder } from '../../folder';
export function useFileDrag(writable: boolean, busy: boolean, current: Folder['current'], trail: Folder['current'][]) {
  const internalDrag = useRef<DriveItem | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [move, setMove] = useState<MoveRequest | null>(null);
  function dragStart(e: DragEvent, item: DriveItem) {
    if (!writable || busy) {
      e.preventDefault();
      return;
    }
    internalDrag.current = item;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-cibo-item', item.id);
  }
  function endDrag() {
    internalDrag.current = null;
    setOverId(null);
  }
  function dropTarget(id: string, path: string) {
    const valid = (e: DragEvent) =>
      writable &&
      !busy &&
      internalDrag.current !== null &&
      id !== (internalDrag.current.parent_id ?? current.id) &&
      id !== internalDrag.current.id &&
      e.dataTransfer.types.includes('application/x-cibo-item');
    return {
      'data-drop-active': overId === id || undefined,
      onDragOver: (e: DragEvent) => {
        if (!valid(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setOverId(id);
      },
      onDragLeave: (e: DragEvent) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget))
          setOverId((old) => (old === id ? null : old));
      },
      onDrop: (e: DragEvent) => {
        if (!valid(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const item = internalDrag.current!;
        if (e.dataTransfer.getData('application/x-cibo-item') === item.id) {
          setMove({
            item,
            source: {
              id: item.parent_id ?? current.id,
              path: (item.location ?? trail.map((t) => t.name)).join(' / '),
            },
            destination: { id, path },
          });
        }
        endDrag();
      },
    };
  }
  return { move, setMove, dragStart, endDrag, dropTarget };
}
