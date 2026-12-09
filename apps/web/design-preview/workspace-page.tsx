import type {ComponentProps, DOMAttributes, ReactNode} from 'react';
import {WorkspaceHero} from '../app/workspace-hero';

export function WorkspacePage({driveList=false,title, scene, breadcrumb, action, dragHandlers, children}:{
  driveList?:boolean; title:string;
  scene:ComponentProps<typeof WorkspaceHero>['scene'];
  breadcrumb?:ReactNode;
  action?:ReactNode;
  dragHandlers?:Pick<DOMAttributes<HTMLElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'>;
  children:ReactNode;
}) {
  return <section className={driveList?"ux-home workspace-page workspace personal-drive-page":"ux-home workspace-page"} data-team-documents={driveList || undefined} aria-label={title} {...dragHandlers}>
    <WorkspaceHero scene={scene} className="ux-banner workspace-page-banner">
      <div className="workspace-page-title">{breadcrumb}<h1>{title}</h1></div>
      {action}
    </WorkspaceHero>
    <div className="ux-body workspace-page-body">{children}</div>
  </section>;
}
