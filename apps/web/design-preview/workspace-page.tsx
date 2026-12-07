import type {ComponentProps, DOMAttributes, ReactNode} from 'react';
import {WorkspaceHero} from '../app/workspace-hero';

export function WorkspacePage({title, scene, breadcrumb, action, dragHandlers, children}:{
  title:string;
  scene:ComponentProps<typeof WorkspaceHero>['scene'];
  breadcrumb?:ReactNode;
  action?:ReactNode;
  dragHandlers?:Pick<DOMAttributes<HTMLElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'>;
  children:ReactNode;
}) {
  return <section className="ux-home workspace-page" aria-label={title} {...dragHandlers}>
    <WorkspaceHero scene={scene} className="ux-banner workspace-page-banner">
      <div className="workspace-page-title">{breadcrumb}<h1>{title}</h1></div>
      {action}
    </WorkspaceHero>
    <div className="ux-body workspace-page-body">{children}</div>
  </section>;
}
