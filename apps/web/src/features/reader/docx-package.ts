import {BlobReader,BlobWriter,ZipReader,ZipWriter} from '@zip.js/zip.js';

const maxPart=8*1024*1024;
const maxTotal=32*1024*1024;
const supported=/^(?:\[Content_Types\]\.xml|_rels\/\.rels|word\/(?:[\w.-]+\.xml|_rels\/[\w.-]+\.rels|theme\/[\w.-]+\.xml|media\/[^/\\:]+\.(?:png|jpg|jpeg|gif|webp)))$/i;

// Pass only bounded, local Word parts to the renderer. STORE avoids a second
// inflation pass and keeps embedded packages and macros outside the viewer.
export async function prepareDocx(blob:Blob,signal:AbortSignal){
  const reader=new ZipReader(new BlobReader(blob),{useWebWorkers:false});
  const writer=new ZipWriter(new BlobWriter(),{level:0,useWebWorkers:false});
  let entries=0,total=0;
  const tooLarge=()=>new Error('서식을 표시하기에는 문서가 큽니다.');
  try{
    for await(const entry of reader.getEntriesGenerator()){
      signal.throwIfAborted();
      if(++entries>4096)throw tooLarge();
      if(entry.directory || !supported.test(entry.filename))continue;
      if(entry.uncompressedSize>maxPart || total+entry.uncompressedSize>maxTotal)throw tooLarge();
      let size=0;
      const chunks:ArrayBuffer[]=[];
      await entry.getData(new WritableStream<Uint8Array>({write(chunk){
        size+=chunk.length;total+=chunk.length;
        if(size>maxPart || total>maxTotal)throw tooLarge();
        chunks.push(new Uint8Array(chunk).buffer);
      }}),{signal,checkSignature:true});
      let part=new Blob(chunks);
      if(/\.(xml|rels)$/i.test(entry.filename)){
        const xml=await part.text();
        if(/<!DOCTYPE/i.test(xml) || xml.includes('\u0000'))throw new Error('지원하지 않는 문서 구성입니다.');
        const relations=entry.filename.endsWith('.rels');
        if(relations || /<(?:[\w.-]+:)?sym[\s/>]/.test(xml)){
          const tree=new DOMParser().parseFromString(xml,'application/xml');
          if(tree.getElementsByTagName('parsererror').length)throw new Error('문서 구성을 읽을 수 없습니다.');
          if(relations){
            for(const rel of Array.from(tree.getElementsByTagNameNS('*','Relationship'))){
              if(rel.getAttribute('TargetMode')?.toLowerCase()==='external')rel.remove();
            }
          }else{
            for(const sym of Array.from(tree.getElementsByTagNameNS('*','sym'))){
              if(!/^[a-f0-9]{1,6}$/i.test(sym.getAttributeNS(sym.namespaceURI,'char')??''))sym.remove();
            }
          }
          part=new Blob([new XMLSerializer().serializeToString(tree)]);
        }
      }
      await writer.add(entry.filename,new BlobReader(part),{signal});
    }
    return await writer.close();
  }finally{await reader.close()}
}
