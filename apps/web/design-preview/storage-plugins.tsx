import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../src/shared/i18n/drive-language';
import { SettingSwitch } from '../src/shared/ui/setting-switch';
import {StorageUsage} from '../src/features/workspace/storage-usage';
import {sampleStorageCapacity} from './storage-capacity';
import {WorkspacePage} from '../src/features/workspace/workspace-page';
import {useState} from 'react';
import {Plus} from 'lucide-react';
import {OneDriveLogo} from '../src/shared/ui/onedrive-logo';
import {locations,makeLocation,save} from './locations';

export function StoragePlugins({onOpen,onChange}:{onOpen:(id:string)=>void;onChange:()=>Promise<void>}) {
  const {t:localizedUi}=useUiLocale();

  const [tab,setTab]=useState<'browse'|'connected'>('browse');
  const [items,setItems]=useState(locations);
  const [disconnect,setDisconnect]=useState<string>();
  const connected=items.filter(item=>item.personal);
  function update(next:typeof items) {
    save('locations',next);
    setItems(next);
    void onChange();
  }
  function connect() {
    update([...items,makeLocation('personal-ms','내 OneDrive','OneDrive',true,false)]);
    setTab('connected');
  }
  return <WorkspacePage title={localizedUi("ui.plugins")} scene="plugins">
    <div className="plugin-switch segmented-control" role="group" aria-label={localizedUi("ui.plugin-view")}>
      <button aria-pressed={tab==='browse'} onClick={()=>setTab('browse')}><LocalizedUiText id="ui.browse"/></button>
      <button aria-pressed={tab==='connected'} onClick={()=>setTab('connected')}><LocalizedUiText id="ui.my-connections"/></button>
    </div>
    <header><h2>{tab==='browse'?localizedUi("ui.personal-storage"):localizedUi("ui.connected-storage")}</h2></header>
    {tab==='browse' ? <article className="plugin-card">
      <OneDriveLogo/><div><strong>Microsoft OneDrive</strong><p><LocalizedUiText id="ui.connect-your-personal-microsoft-onedrive-account"/></p></div>
      {connected.length ? <button onClick={()=>setTab('connected')}><LocalizedUiText id="ui.view-connections"/></button> :
        <button className="preview-primary" onClick={connect}><Plus size={15}/><LocalizedUiText id="ui.sample-connection"/></button>}
    </article> : connected.length ? connected.map(item=><article className="plugin-card" key={item.id}>
      <OneDriveLogo/><div><strong>{item.name}</strong><p>Microsoft OneDrive</p><StorageUsage capacity={sampleStorageCapacity[item.id]} scope="Microsoft 계정 통합 저장소 · 샘플"/></div>
      <div className="plugin-actions"><button onClick={()=>onOpen(item.id)}><LocalizedUiText id="ui.open"/></button>
        {disconnect===item.id ? <><button onClick={()=>{update(items.filter(row=>row.id!==item.id));setDisconnect(undefined);}}><LocalizedUiText id="ui.confirm-disconnect"/></button><button onClick={()=>setDisconnect(undefined)}><LocalizedUiText id="ui.cancel"/></button></> :
         <button onClick={()=>setDisconnect(item.id)}><LocalizedUiText id="ui.disconnect"/></button>}</div>
      <SettingSwitch className="plugin-agent" label={localizedUi("ui.agent-read-access")} description={localizedUi("ui.the-sample-agent-can-search-this-2")}
        checked={item.agent} onChange={e=>update(items.map(row=>row.id===item.id?{...row,agent:e.target.checked}:row))}/>
    </article>) : <p><LocalizedUiText id="ui.no-onedrive-connections"/></p>}
  </WorkspacePage>;
}
