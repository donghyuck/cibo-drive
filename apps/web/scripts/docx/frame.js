// This page runs in an opaque-origin sandbox. Only the embedding window can send a document.
window.addEventListener('message', async function initialize(event) {
  if(event.source!==parent || event.data?.type!=='render-docx' || !event.ports[0])return;
  window.removeEventListener('message',initialize);
  const port=event.ports[0];
  const paper=document.getElementById('paper');
  let zoom=null;
  function reportEdges(){
    const el=document.scrollingElement;
    if(el)port.postMessage({type:'edges',first:el.scrollTop<=1,last:el.scrollTop+el.clientHeight>=el.scrollHeight-1});
  }
  function layout(){
    const pages=paper.querySelectorAll('section.docx');
    let width=0;
    for(const page of pages)width=Math.max(width,page.offsetWidth);
    if(!width)return;
    const scale=zoom ?? Math.min(1,Math.max(0.1,(document.documentElement.clientWidth-24)/width));
    paper.style.zoom=String(scale);
    port.postMessage({type:'scale',scale});reportEdges();
  }
  port.onmessage=({data})=>{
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
    await docx.renderAsync(event.data.blob,paper,undefined,{inWrapper:false,useBase64URL:true,renderAltChunks:false});
    if(!paper.querySelector('section.docx'))throw Error('empty document');
    for(const link of paper.querySelectorAll('a[href]'))link.removeAttribute('href');
    window.addEventListener('resize',layout);
    window.addEventListener('scroll',reportEdges,{passive:true});
    new ResizeObserver(reportEdges).observe(paper);
    layout();port.postMessage({type:'ready'});
  }catch{port.postMessage({type:'error'})}
});
