import {useEffect,useRef,useState,type ReactNode} from 'react';
import {ChevronLeft,ChevronRight,ChevronDown,ChevronUp} from 'lucide-react';
import {useDriveLocale} from '../../shared/i18n/drive-language';
import {Dropdown,IconButton} from '../../shared/ui/ui-controls';

export function usePage<T>(rows:T[],scope='',initial=25) {
  const [size,setSize]=useState(initial);
  const [position,setPosition]=useState({scope,page:1});
  const pages=Math.max(1,Math.ceil(rows.length/size));
  const page=scope===position.scope?Math.min(pages,position.page):1;
  if(scope!==position.scope || page!==position.page)setPosition({scope,page});
  const start=(page-1)*size;
  function go(next:number){setPosition({scope,page:Math.max(1,Math.min(pages,next))})}
  const controls=rows.length>Math.min(initial,10)
    ? <Pagination total={rows.length} page={page} size={size} pages={pages} go={go}
        resize={value=>{setSize(value);go(1)}}/> : null;
  return {items:rows.slice(start,start+size),controls,page,go,size};
}

function Pagination({total,page,size,pages,go,resize}:{
  total:number;page:number;size:number;pages:number;go:(n:number)=>void;resize:(n:number)=>void;
}){
  const {label}=useDriveLocale();
  const numbers=new Set([1,pages,page-1,page,page+1]);
  if(page<=2)numbers.add(3);
  if(page>=pages-1)numbers.add(pages-2);
  const buttons:ReactNode[]=[];
  let previous=0;
  for(const n of [...numbers].sort((a,b)=>a-b)){
    if(n<1||n>pages)continue;
    if(n-previous>1)buttons.push(<span key={'gap'+n} aria-hidden>…</span>);
    buttons.push(<button type="button" key={n} aria-current={n===page?'page':undefined}
      aria-label={label(n+'페이지','Page '+n)} onClick={()=>go(n)}>{n}</button>);
    previous=n;
  }
  return <div className="pager-shell"><nav className="ui-pager" aria-label={label('페이지 이동','Pagination')}>
    <small aria-live="polite">{(page-1)*size+1}–{Math.min(page*size,total)} / {total}</small>
    <Dropdown label={label('페이지당 항목','Items per page')} value={size} onChange={e=>resize(Number(e.target.value))}>
      {[10,25,50,100].map(n=><option key={n} value={n}>{label(n+'개씩',n+' / page')}</option>)}
    </Dropdown>
    <div className="pager-nav">
      <IconButton label={label('이전 페이지','Previous page')} disabled={page===1} onClick={()=>go(page-1)}><ChevronLeft/></IconButton>
      <div className="pager-numbers">{buttons}</div><span className="pager-simple">{page} / {pages}</span>
      <IconButton label={label('다음 페이지','Next page')} disabled={page===pages} onClick={()=>go(page+1)}><ChevronRight/></IconButton>
    </div>
  </nav></div>
}

export function PagedRows<T extends {id:string}>({rows,scope,children,inspectedId}:{
  rows:T[];scope:string;children:(items:T[])=>ReactNode;inspectedId?:string;
}){
  const {items,controls,size,go}=usePage(rows,scope);
  const lastFocus=useRef<string|undefined>(undefined);
  useEffect(()=>{
    if(inspectedId===lastFocus.current)return;
    lastFocus.current=inspectedId;
    const index=rows.findIndex(item=>item.id===inspectedId);
    if(index>=0)go(Math.floor(index/size)+1);
  },[inspectedId,rows,size,go]);
  return <>{children(items)}{controls}</>;
}

export function DetailNavigation({index,count,select}:{index:number;count:number;select:(index:number)=>void}){
  const {label}=useDriveLocale();
  if(index<0||count<2)return null;
  return <div className="detail-nav">
    <span>{index+1} / {count}</span>
    <IconButton label={label('이전 항목','Previous item')} disabled={!index} onClick={()=>select(index-1)}><ChevronUp/></IconButton>
    <IconButton label={label('다음 항목','Next item')} disabled={index===count-1} onClick={()=>select(index+1)}><ChevronDown/></IconButton>
  </div>
}

export function useListLayout(key:string, fallback:'list'|'grid'='list'){
  const [layout,setLayout]=useState<'list'|'grid'>(()=>{
    try{
      const saved=localStorage.getItem(key);
      if(saved==='grid'||saved==='list')return saved;
    }catch{}
    return fallback;
  });
  function change(value:'list'|'grid'){
    setLayout(value);
    try{localStorage.setItem(key,value)}catch{}
  }
  return {layout,onChange:change,className:'collection-view'};
}

export function DetailSurface({modal,title,close,children}:{
  modal:boolean;title:string;close:()=>void;children:ReactNode;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const panel=useRef<HTMLElement>(null);
  useEffect(()=>{
    if(modal){
      const node=dialog.current!;
      node.showModal();
      return ()=>node.close();
    }
    if(matchMedia('(max-width:800px)').matches)panel.current?.scrollIntoView({block:'nearest'});
  },[modal]);
  if(modal)return <dialog ref={dialog} aria-label={title} className="member-info member-modal" onCancel={close}>{children}</dialog>;
  return <aside ref={panel} className="member-info" aria-label={title} onKeyDown={event=>{
    if(event.key==='Escape')close();
  }}>{children}</aside>;
}
