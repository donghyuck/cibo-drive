import { Folder } from 'lucide-react';

export function DriveFolderIcon({ size, className }: { size?: number; className?: string }) {
  return <Folder size={size} className={className ? 'drive-folder-icon ' + className : 'drive-folder-icon'}
    fill="#efbc50" color="#b88529" strokeWidth={1.3} aria-hidden="true" />;
}
