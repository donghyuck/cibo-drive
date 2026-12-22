'use client';

import type { ReactNode } from 'react';
import { DriveTheme,useDriveAppearance } from '../drive-theme';
export function PublicTheme({children}: {children:ReactNode}) {
  const theme=useDriveAppearance();
  return <DriveTheme.Provider value={theme}><div className="public-site shell design-preview-shell" data-appearance={theme.appearance} style={theme.style}>{children}</div></DriveTheme.Provider>;
}
