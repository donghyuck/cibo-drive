import { SettingSwitch } from '../app/setting-switch';
import {StorageUsage} from '../app/storage-usage';
import {sampleStorageCapacity} from './storage-capacity';
import {WorkspacePage} from './workspace-page';
import {useState} from 'react';
import {Plus} from 'lucide-react';
import {OneDriveLogo} from './onedrive-logo';
import {locations,makeLocation,save} from './locations';

export function StoragePlugins({onOpen,onChange}:{onOpen:(id:string)=>void;onChange:()=>Promise<void>}) {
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
  return <WorkspacePage title="플러그인" scene="plugins">
    <div className="plugin-switch segmented-control" role="group" aria-label="플러그인 보기">
      <button aria-pressed={tab==='browse'} onClick={()=>setTab('browse')}>둘러보기</button>
      <button aria-pressed={tab==='connected'} onClick={()=>setTab('connected')}>내 연결</button>
    </div>
    <header><h2>{tab==='browse'?'개인 저장소':'연결된 저장소'}</h2></header>
    {tab==='browse' ? <article className="plugin-card">
      <OneDriveLogo/><div><strong>Microsoft OneDrive</strong><p>개인 Microsoft 계정의 OneDrive를 연결해 원래 폴더 구조대로 파일을 탐색할 수 있습니다.</p></div>
      {connected.length ? <button onClick={()=>setTab('connected')}>연결 보기</button> :
        <button className="preview-primary" onClick={connect}><Plus size={15}/>샘플 연결</button>}
    </article> : connected.length ? connected.map(item=><article className="plugin-card" key={item.id}>
      <OneDriveLogo/><div><strong>{item.name}</strong><p>Microsoft OneDrive</p><StorageUsage capacity={sampleStorageCapacity[item.id]} scope="Microsoft 계정 통합 저장소 · 샘플"/></div>
      <div className="plugin-actions"><button onClick={()=>onOpen(item.id)}>열기</button>
        {disconnect===item.id ? <><button onClick={()=>{update(items.filter(row=>row.id!==item.id));setDisconnect(undefined);}}>해제 확인</button><button onClick={()=>setDisconnect(undefined)}>취소</button></> :
         <button onClick={()=>setDisconnect(item.id)}>연결 해제</button>}</div>
      <SettingSwitch className="plugin-agent" label="에이전트 읽기 허용" description="샘플 에이전트가 이 OneDrive 연결을 검색할 수 있습니다."
        checked={item.agent} onChange={e=>update(items.map(row=>row.id===item.id?{...row,agent:e.target.checked}:row))}/>
    </article>) : <p>연결된 OneDrive가 없습니다.</p>}
  </WorkspacePage>;
}
