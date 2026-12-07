import { LoadingImage } from './loading-image';
import type { ReactNode } from 'react';
import archive from './workspace-archive.webp';
import keywords from './workspace-keywords.webp';
import knowledge from './workspace-knowledge.webp';
import netConnect from './workspace-net-connect.webp';
import trash from './workspace-trash.webp';
import plugins from './workspace-plugins.webp';
import personal from './workspace-personal.webp';
import keywordArchive from './workspace-keywords-preview.webp';
import driveHome from './workspace-home.webp';

const artwork = { drive: archive, keywords, knowledge, netConnect, trash, plugins, personal, keywordArchive, driveHome };

export function WorkspaceHero({scene,className,children,root}: {
  scene?: keyof typeof artwork;
  className: string;
  children: ReactNode;
  root?: boolean;
}) {
  const art = scene ? artwork[scene] : undefined;
  return <header className={art ? className+' workspace-hero' : className} data-root={root || undefined}>
    {art && <div className="workspace-hero-backdrop" aria-hidden="true" data-scene={scene}>
      <LoadingImage src={art.src} width={art.width} height={art.height} alt="" decoding="async" loading={scene==='drive' ? 'eager' : 'lazy'} />
    </div>}
    {children}
  </header>;
}
