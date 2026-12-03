import type { ReactNode } from 'react';

export function LoadingStatus({ children }: { children: ReactNode }) {
  return (
    <p className="loading-status" role="status">
      <span className="loading-spinner" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
