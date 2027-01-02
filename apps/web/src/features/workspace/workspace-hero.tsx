import { LoadingImage } from '../../shared/ui/loading-image';
import type { ReactNode } from 'react';
import archive from '../../../app/workspace-ink-archive.webp';
import home from '../../../app/workspace-ink-home.webp';
import search from '../../../app/workspace-ink-search.webp';
import integrated from '../../../app/workspace-ink-integrated.webp';
import keywords from '../../../app/workspace-ink-keywords.webp';
import connections from '../../../app/workspace-ink-connections.webp';
import plugins from '../../../app/workspace-ink-plugins.webp';
import approval from '../../../app/workspace-ink-approval.webp';
import trash from '../../../app/workspace-trash.webp';

const artwork = {
  drive: archive,
  driveHome: home,
  keywords,
  knowledge: search,
  netConnect: search,
  storageSearch: integrated,
  keywordArchive: keywords,
  plugins,
  personal: connections,
  approval,
  trash,
};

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
