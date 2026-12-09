// This page runs in an opaque-origin sandbox. Only the embedding window can send a document.
window.addEventListener('message', async function initialize(event) {
  if(event.source!==parent || event.data?.type!=='render-docx' || !event.ports[0])return;
  window.removeEventListener('message',initialize);
  const port=event.ports[0];
  const paper=document.getElementById('paper');
  let zoom=null;
  function pageIndex(pages){
    const el=document.scrollingElement;
    if(!el || el.scrollTop<=1)return 0;
    if(el.scrollTop+el.clientHeight>=el.scrollHeight-1)return pages.length-1;
    return Math.max(0,pages.findLastIndex(page=>page.getBoundingClientRect().top<=24));
  }
  function reportEdges(){
    const el=document.scrollingElement;
    const pages=[...paper.querySelectorAll('section.docx')];
    if(pages.length)port.postMessage({type:'page',current:pageIndex(pages)+1,total:pages.length});
    if(el)port.postMessage({type:'edges',first:el.scrollTop<=1,last:el.scrollTop+el.clientHeight>=el.scrollHeight-1});
  }
  function layout(){
    const pages=paper.querySelectorAll('section.docx');
    let width=0;
    for(const page of pages)width=Math.max(width,page.offsetWidth);
    if(!width)return;
    const scale=zoom ?? Math.min(1,Math.max(0.1,(document.documentElement.clientWidth-24)/width));
    paper.style.zoom=String(scale);
    if(pages.length>1){
      const last=pages[pages.length-1].getBoundingClientRect();
      paper.parentElement.style.paddingBottom=Math.max(12,document.documentElement.clientHeight-last.height)+'px';
    }
    port.postMessage({type:'scale',scale});reportEdges();
  }
  port.onmessage=({data})=>{
    if(data.type==='page'){
      const pages=[...paper.querySelectorAll('section.docx')];
      const cur=pageIndex(pages);
      pages[Math.max(0,Math.min(pages.length-1,Math.max(0,cur)+data.delta))]?.scrollIntoView();reportEdges();return;
    }
    if(data.type==='turn'){
      window.scrollBy(0,(data.delta===1?1:-1)*document.documentElement.clientHeight);return;
    }
    zoom=typeof data.zoom==='number'?Math.min(2,Math.max(.1,data.zoom)):null;
    document.body.classList.toggle('night',data.night===true);
    layout();
  };
  // Links in imported files are displayed as text and must not navigate the frame.
  for(const name of ['click','auxclick'])document.addEventListener(name,e=>{
    if(e.target instanceof Element && e.target.closest('a'))e.preventDefault();
  },true);
  window.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();port.postMessage({type:'escape'})}});
  try{
    await docx.renderAsync(event.data.blob,paper,undefined,{inWrapper:false,useBase64URL:true,renderAltChunks:false,ignoreLastRenderedPageBreak:false});
    if(!paper.querySelector('section.docx'))throw Error('empty document');
    const pages=paper.querySelectorAll('section.docx');
    pages.forEach((page,i)=>{
      if(!page.style.width)page.style.width='8.5in';
      if(!page.style.minHeight)page.style.minHeight='11in';
      page.setAttribute('aria-label',(i+1)+'쪽');
    });
    for(const link of paper.querySelectorAll('a[href]'))link.removeAttribute('href');
    window.addEventListener('resize',layout);
    window.addEventListener('scroll',reportEdges,{passive:true});
    new ResizeObserver(reportEdges).observe(paper);
    layout();port.postMessage({type:'ready'});
  }catch{port.postMessage({type:'error'})}
});
