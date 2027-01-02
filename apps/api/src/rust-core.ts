import { readFileSync } from 'node:fs';

interface Core {
  memory: WebAssembly.Memory;
  reserve(n:number):number;
  missing(required:number,granted:number):number;
  oauth_valid():number;
  onedrive(status:number):number;
  credential(reauth:number,remaining:number):number;
  mybox(...flags:number[]):number;
  ignored(pathBytes:number,folder:number):number;
  attachment():number;
  editable(pending:number,nonce:number,remaining:number):number;
  grant(both:number,id:number,token:number):number;
  passage(chapter:number,previous:number):number;
}

function load() {
  if (process.env.CIBO_RUST_CORE !== 'isolated') return;
  if (process.env.GITHUB_ACTIONS !== 'true' && process.env.CIBO_FIXTURE !== 'isolated')
    throw Error('Rust core requires isolated fixtures');
  const path = new URL('../../rust-api/target/core.wasm',import.meta.url);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)));
  return instance.exports as unknown as Core;
}
export const core = load();

// Calls are synchronous and cannot yield between writing input and reading output.
export function input(wasm:Core,value:string) {
  const bytes=Buffer.from(value);
  const ptr=wasm.reserve(bytes.length);
  new Uint8Array(wasm.memory.buffer,ptr,bytes.length).set(bytes);
  return wasm;
}
