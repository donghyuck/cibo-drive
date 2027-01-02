import {apiResponse} from '../../shared/api/drive-api';

export async function downloadZip(items:{name:string;path:string}[],filename:string){
    const {ZipWriter,BlobWriter}=await import('@zip.js/zip.js');
    const zip=new ZipWriter(new BlobWriter('application/zip'),{useWebWorkers:false});
    const names=new Set<string>();
    for(const [index,item] of items.entries()){
      const response=await apiResponse(item.path);
      if(!response.body)throw Error('원본을 내려받을 수 없습니다.');
      let name=item.name;
      while(names.has(name))name=(index+1)+'-'+name;
      names.add(name);
      await zip.add(name,response.body);
    }
    const url=URL.createObjectURL(await zip.close());
    const link=document.createElement('a');link.href=url;link.download=filename;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
