import type {ComponentProps, ReactNode} from 'react';
import {ChevronDown, ExternalLink} from 'lucide-react';

export function Button({className='', type='button', ...props}:ComponentProps<'button'>) {
  return <button type={type} className={'ui-button '+className} {...props}/>;
}

export function ButtonGroup({label,joined=false,className='',...props}:ComponentProps<'div'> & {label:string;joined?:boolean}) {
  return <div role="group" aria-label={label} data-joined={joined||undefined} className={'ui-actions '+className} {...props}/>;
}

export function SearchInput(props:Omit<ComponentProps<'input'>,'type'>) {
  return <input type="search" enterKeyHint="search" {...props}/>;
}

export function IconButton({label,className='',...props}:ComponentProps<'button'> & {label:string}) {
  return <button type="button" {...props} className={'ui-round '+className} aria-label={label} data-tooltip={label}/>;
}

export function Accordion({title,children,className=''}:{title:ReactNode;children:ReactNode;className?:string}) {
  return <details className={'ui-disclosure '+className}><summary>{title}<ChevronDown size={16} aria-hidden/></summary>{children}</details>;
}

export function Link({children,...props}:ComponentProps<'a'>) {
  return <a className="ui-link" {...props}>{children}{props.target==='_blank'&&<ExternalLink size={15} aria-hidden/>}</a>;
}

export function Dropdown({label,...props}:ComponentProps<'select'> & {label?:string}) {
  return <select aria-label={label} {...props}/>;
}

export function Progress({label,max=100,className='',...props}:ComponentProps<'progress'> & {label:string}) {
  return <progress className={'ui-progress '+className} aria-label={label} max={max} {...props}/>;
}

export function ToggleGroup({label,children,className=''}:{label:string;children:ReactNode;className?:string}) {
  return <div className={className+' segmented-control segmented-control-icons'} role="group" aria-label={label}>{children}</div>;
}
