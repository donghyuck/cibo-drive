import {DriveHeader,type DriveActions} from '../app/drive-header';
import type {ComponentProps, DOMAttributes, ReactNode} from 'react';
import {WorkspaceHero} from '../app/workspace-hero';

export function WorkspacePage({driveList=false,driveActions,title, scene, breadcrumb, action, dragHandlers, children}:{
  driveList?:boolean; driveActions?:DriveActions; title:string;
  scene:ComponentProps<typeof WorkspaceHero>['scene'];
  breadcrumb?:ReactNode;
  action?:ReactNode;
  dragHandlers?:Pick<DOMAttributes<HTMLElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'>;
  children:ReactNode;
}) {
  if(driveList)return <section className="workspace personal-drive-page" data-team-documents="true" aria-label={title} {...dragHandlers}>
    <div className="workspace-flow"><div className="content">
      <DriveHeader personal scene={scene} path={breadcrumb} heading={<h1 className="folder-heading">{title}</h1>} actions={driveActions}/>
      {children}
    </div></div>
  </section>;
  return <section className="ux-home workspace-page" aria-label={title}
    data-compact-banner={scene === 'driveHome' || scene === 'plugins' ? true : undefined} {...dragHandlers}>
    <WorkspaceHero scene={scene} className="ux-banner workspace-page-banner">
      <div className="workspace-page-title">{breadcrumb}<h1>{title}</h1></div>
      {action}
    </WorkspaceHero>
    <div className="ux-body workspace-page-body">{children}</div>
  </section>;
}
