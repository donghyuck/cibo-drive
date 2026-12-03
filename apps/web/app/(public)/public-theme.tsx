'use client';

import type { ReactNode } from 'react';
import { useDriveAppearance } from '../drive-theme';
export function PublicTheme({children}: {children:ReactNode}) {
  const theme=useDriveAppearance();
  return <div className="public-site shell" data-appearance={theme.appearance} style={theme.style}>{children}</div>;
}
