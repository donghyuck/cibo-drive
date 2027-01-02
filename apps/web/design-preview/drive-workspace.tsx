import { UiText as LocalizedUiText,useDriveLocale as useUiLocale } from '../src/shared/i18n/drive-language';
import { SettingSwitch } from '../src/shared/ui/setting-switch';
import { OperationNoticeContext } from '../src/features/workspace/operation-toast';
import { useContext,useRef,useState } from 'react';
import { Copy } from 'lucide-react';
import { StorageProviderIcon,storageProvider } from '../src/features/workspace/storage-provider';
import { StorageUsage } from '../src/features/workspace/storage-usage';
import { sampleStorageCapacity } from './storage-capacity';
import docs from './documents.json';
import { locations,makeLocation,originFor,pathFor,save,sourceUrl } from './locations';

export function LocationSettings({personal,changed}:{personal:boolean;changed:()=>Promise<void>}) {
  const {t:localizedUi}=useUiLocale();

  const [items,setItems]=useState(locations);
  const [name,setName]=useState('');
  const [provider,setProvider]=useState('');
  const registered=items.filter(row=>row.personal===personal);
  function update(next:typeof items) {save('locations',next);setItems(next);void changed();}
  return <section className="admin ux-settings"><h2>{personal?localizedUi("ui.personal-storage"):localizedUi("ui.team-storage")}</h2>
    <section className="operation-block"><header><h3><LocalizedUiText id="ui.available-storage"/></h3></header>
      <div className="storage-catalog">{(personal ? ['OneDrive'] : ['oci','naver']).map(key=>{
        const vendor=storageProvider(key);
        return <article className="plugin-card" key={key}>
          <StorageProviderIcon provider={key}/><div><strong>{vendor.name}</strong><p>{vendor.ko}</p></div>
          <button type="button" aria-expanded={provider===key} onClick={()=>{setProvider(key);setName('');}}><LocalizedUiText id="ui.sample-connection"/></button>
        </article>;
      })}</div>
      {provider && <form onSubmit={event=>{
        event.preventDefault();
        if(!name.trim())return;
        update([...items,makeLocation(crypto.randomUUID(),name.trim(),provider,personal,!personal)]);
        setProvider('');
      }}>
        <h3>{storageProvider(provider).name} <LocalizedUiText id="ui.connect"/></h3>
        <label><LocalizedUiText id="ui.display-name"/><input autoFocus value={name} maxLength={60} onChange={event=>setName(event.target.value)} placeholder={localizedUi("ui.project-library")} required/></label>
        <div className="storage-form-actions"><button type="button" onClick={()=>setProvider('')}><LocalizedUiText id="ui.cancel"/></button><button className="primary"><LocalizedUiText id="ui.add-storage"/></button></div>
      </form>}
    </section>
    <section className="operation-block"><header><h3><LocalizedUiText id="ui.registered-storage"/></h3></header>
      {registered.length ? <ul className="operation-list">{registered.map(row=><li key={row.id} className="ux-setting-row">
        <StorageProviderIcon provider={row.provider}/><div><strong>{row.name}</strong><small>{storageProvider(row.provider).name}</small><StorageUsage capacity={sampleStorageCapacity[row.id]} scope="Cibo 관리 파일 · 샘플"/></div>
        <SettingSwitch className="storage-agent-switch" label={localizedUi("ui.agent-read-access")} description={localizedUi("ui.the-sample-agent-can-search-this")}
          checked={row.agent} onChange={event=>update(items.map(item=>item.id===row.id?{...item,agent:event.target.checked}:item))}/>
      </li>)}</ul> : <p><LocalizedUiText id="ui.no-storage-registered"/></p>}
    </section></section>;
}

export function AgentSelection({ids,question}:{ids:string[];question:string}) {
  const [excluded,setExcluded]=useState<string[]>([]);
  const notify=useContext(OperationNoticeContext);
  const dialog=useRef<HTMLDialogElement>(null);
  const records=docs.filter(d=>ids.includes(d.id));
  if(!records.length)return null;
  const allowed=(id:string)=>locations().some(r=>r.id===id&&r.agent);
  const chosen=records.filter(d=>!excluded.includes(d.id)&&allowed(originFor(d)));
  const task=[question,'아래 문서에서 근거를 찾아 원문 위치와 함께 답해줘.',...chosen.map(d=>d.title+' · '+pathFor(d).join(' / ')+' · 3줄\n'+location.origin+sourceUrl(d.id)+'&segment=0&revision=1&offset=0&length='+Array.from(d.text).length)].join('\n\n');
  async function copyTask(){
    try {await navigator.clipboard.writeText(task);notify({message:'복사했습니다. Codex에 붙여넣으세요.'});}
    catch {dialog.current?.showModal();dialog.current?.querySelector('textarea')?.select();}
  }
  return <div className="ux-agent">
    <div className="ux-copy-row"><button disabled={!chosen.length} onClick={()=>void copyTask()}><Copy size={16}/><LocalizedUiText id="ui.questions-and-sources-for-codex"/> {chosen.length}<LocalizedUiText id="ui.items-copy" englishLeadingSpace/></button>
    </div>
    <details><summary><LocalizedUiText id="ui.select-documents-to-include"/></summary>{records.map(d=><label key={d.id}>
      <input type="checkbox" disabled={!allowed(originFor(d))} checked={!excluded.includes(d.id)&&allowed(originFor(d))}
        onChange={e=>{setExcluded(e.target.checked?excluded.filter(id=>id!==d.id):[...excluded,d.id]);}}/>
      {d.title}{!allowed(originFor(d))&&<small><LocalizedUiText id="ui.agent-read-permission-required"/></small>}</label>)}</details>
    <dialog ref={dialog} className="ux-dialog"><h2><LocalizedUiText id="ui.questions-and-sources-for-codex"/></h2><p><LocalizedUiText id="ui.copy-the-selection-and-paste-it"/></p><textarea readOnly value={task}/><footer><button onClick={()=>dialog.current?.close()}><LocalizedUiText id="ui.close"/></button></footer></dialog></div>;
}

export function AgentScopePreview() {
  const {t:localizedUi}=useUiLocale();

  const [question,setQuestion]=useState('검수 기준을 비교해줘');
  const [hits,setHits]=useState<{fileId:string;name:string;text:string;path:string[]}[]|null>(null);
  const roots=locations().filter(r=>r.agent);
  return <section className="admin ux-settings"><h2><LocalizedUiText id="ui.preview-agent-search"/></h2><p><LocalizedUiText id="ui.read-access-scope"/> {roots.map(r=>r.name).join(', ') || localizedUi("ui.no-authorized-storage")}</p>
    <form onSubmit={async e=>{e.preventDefault();const {api}=await import('../src/shared/api/drive-api');const data=await api('search/passages',{method:'POST',body:JSON.stringify({question,previewRoots:roots.map(r=>r.id)})});setHits(data.results);}}>
    <label><LocalizedUiText id="ui.agent-question"/><input value={question} onChange={e=>setQuestion(e.target.value)}/></label><button disabled={!question.trim()}><LocalizedUiText id="ui.test-search"/></button></form>
    {hits && <div aria-live="polite"><strong><LocalizedUiText id="ui.search-evidence"/> {hits.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></strong>{hits.map(hit=><p key={hit.fileId}><a href={sourceUrl(hit.fileId)} target="_blank" rel="noopener">{hit.path.join(' / ')} <LocalizedUiText id="ui.3-lines"/></a><br/>{hit.text}</p>)}</div>}</section>;
}
