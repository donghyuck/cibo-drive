import type { ReactNode } from 'react';

export function LoadingStatus({ children, preview = false }: { children: ReactNode; preview?: boolean }) {
  return (
    <p className={preview ? 'loading-status preview-loading-status' : 'loading-status'} role="status">
      <span className="loading-spinner" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
