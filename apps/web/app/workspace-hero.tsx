import type { ReactNode } from 'react';
import archive from './workspace-archive.webp';
import keywords from './workspace-keywords.webp';
import knowledge from './workspace-knowledge.webp';
import trash from './workspace-trash.webp';

const artwork = { drive: archive, keywords, knowledge, trash };

export function WorkspaceHero({scene,className,children,root}: {
  scene?: keyof typeof artwork;
  className: string;
  children: ReactNode;
  root?: boolean;
}) {
  const art = scene ? artwork[scene] : undefined;
  return <header className={art ? className+' workspace-hero' : className} data-root={root || undefined}>
    {art && <div className="workspace-hero-backdrop" aria-hidden="true" data-scene={scene}>
      <img src={art.src} width={art.width} height={art.height} alt="" decoding="async" loading={scene==='drive' ? 'eager' : 'lazy'} />
    </div>}
    {children}
  </header>;
}
