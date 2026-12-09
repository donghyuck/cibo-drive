import {createHash} from 'node:crypto';
import {cp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';

const require=createRequire(import.meta.url);
const renderer=dirname(require.resolve('docx-preview'));
const zip=dirname(createRequire(require.resolve('docx-preview')).resolve('jszip/package.json'));
const target=new URL('../public/docx-reader/',import.meta.url);
await mkdir(target,{recursive:true});
const scripts=await Promise.all([
  join(zip,'dist/jszip.min.js'),join(renderer,'docx-preview.min.js'),new URL('docx/frame.js',import.meta.url),
].map(file=>readFile(file,'utf8').then(source=>source.replace(/\r\n?/g,'\n').replace(/<\/script/gi,'<\\/script'))));
const hashes=scripts.map(s=>"'sha256-"+createHash('sha256').update(s).digest('base64')+"'");
const template=await readFile(new URL('docx/frame.html',import.meta.url),'utf8');
await writeFile(new URL('reader.html',target),template.replace('SCRIPT_HASHES',hashes.join(' ')).replace('<!--scripts-->',()=>scripts.map(s=>'<script>'+s+'</script>').join('\n')));
await cp(join(renderer,'../LICENSE'),new URL('docx-preview-LICENSE.txt',target));
await cp(join(zip,'LICENSE.markdown'),new URL('jszip-LICENSE.txt',target));
