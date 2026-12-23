import type {ComponentProps, ReactNode} from 'react';
import {ChevronDown, ExternalLink} from 'lucide-react';

export function IconButton({label,className='',...props}:ComponentProps<'button'> & {label:string}) {
  return <button type="button" {...props} className={'ui-round '+className} aria-label={label} data-tooltip={label}/>;
}

export function Accordion({title,children}:{title:string;children:ReactNode}) {
  return <details className="ui-disclosure"><summary>{title}<ChevronDown size={16} aria-hidden/></summary>{children}</details>;
}

export function Link({children,...props}:ComponentProps<'a'>) {
  return <a className="ui-link" {...props}>{children}{props.target==='_blank'&&<ExternalLink size={15} aria-hidden/>}</a>;
}

export function Dropdown({label,...props}:ComponentProps<'select'> & {label:string}) {
  return <select aria-label={label} {...props}/>;
}

export function Progress({label,value}:{label:string;value?:number}) {
  return <progress className="ui-progress" aria-label={label} max={100} value={value}/>;
}

export function ToggleGroup({label,children,className=''}:{label:string;children:ReactNode;className?:string}) {
  return <div className={className+' segmented-control segmented-control-icons'} role="group" aria-label={label}>{children}</div>;
}
