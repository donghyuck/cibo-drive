import { useState, type DragEvent,type ReactNode } from 'react';
import { Upload } from 'lucide-react';

export function useFileDrop(enabled: boolean, onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  return {
    active: enabled && dragging,
    handlers: {
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
        setDragging(enabled);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          setDragging(false);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.files.length) return;
        event.preventDefault();
        setDragging(false);
        if (enabled && event.dataTransfer.files.length) onFiles(Array.from(event.dataTransfer.files));
      },
    },
  };
}

export function FileDropNotice({ children }: { children: ReactNode }) {
  return <div className="upload-zone" data-dragging role="status">
    <Upload size={17} aria-hidden="true"/><span>{children}</span>
  </div>;
}
