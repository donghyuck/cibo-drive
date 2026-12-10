import { SettingSwitch } from './setting-switch';
import {EditButton} from './workspace-buttons';
import { useContext, useRef, useState } from 'react';
import { CatalogTypes } from './catalog-fields';
import { api, post } from './drive-api';

const blank = {name:'', description:'', terms:'', active:true};

export function DocumentTypeSettings({onSaved}: {onSaved: (types: React.ContextType<typeof CatalogTypes>)=>void}) {
  const definitions = useContext(CatalogTypes);
  const dialog = useRef<HTMLDialogElement>(null);
  const [id,setId] = useState('');
  const [form,setForm] = useState(blank);
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState<{message:string; error?:boolean}>();

  function choose(nextId:string) {
    const next=definitions.find(type=>type.id===nextId);
    setId(nextId);
    setStatus(undefined);
    setForm(next ? {...next,terms:next.terms.join('\n')} : blank);
    dialog.current?.showModal();
  }
  return <section className="admin document-type-settings">
    <h2>자료 유형</h2>
    <p>모든 문서 공간에 공통 적용됩니다. 분류 단어는 새로 올리거나 선택해 재처리한 문서에 적용됩니다.</p>
    <section className="operation-block">
      <header><h3>등록된 자료 유형</h3><button type="button" disabled={busy} onClick={()=>choose('')}>자료 유형 추가</button></header>
      <div className="operation-column-head" aria-hidden="true"><span>자료 유형</span><span>상태</span><span>작업</span></div>
      <ul className="operation-list operation-columns">{definitions.map(type=><li key={type.id}>
        <div><strong>{type.name}</strong><small>{type.description}</small></div>
        <span className="operation-state">{type.active?'사용 중':'비활성'}</span>
        <EditButton label={type.name + ' 편집'} disabled={busy} onClick={()=>choose(type.id)}/>
      </li>)}</ul>
    </section>
    <dialog className="ux-dialog operation-editor" ref={dialog} aria-labelledby="type-editor-title" onCancel={event=>{if(busy)event.preventDefault();}}>
    <form onSubmit={async event=>{
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setStatus(undefined);
      try {
        await post('admin/document-types'+(id ? '/'+encodeURIComponent(id) : ''),{
          ...form, terms:form.terms.split(/\r?\n/).map(term=>term.trim()).filter(Boolean),
        });
        onSaved(await api('document-types'));
        dialog.current?.close();
        setStatus({message:'자료 유형을 저장했습니다.'});
      } catch (error) {
        setStatus({message:(error as Error).message,error:true});
      } finally { setBusy(false); }
    }}>
      <h3 id="type-editor-title">{id?'자료 유형 편집':'새 자료 유형'}</h3>
      {status?.error && <p role="alert">{status.message}</p>}
      <label>유형명<input autoFocus required maxLength={80} value={form.name} onChange={event=>setForm({...form,name:event.target.value})}/></label>
      <label>설명<input required maxLength={500} value={form.description} onChange={event=>setForm({...form,description:event.target.value})}/></label>
      {id!=='unclassified' && <>
        <label>분류 단어 (한 줄에 하나, 최대 30개)
          <textarea rows={5} value={form.terms} onChange={event=>setForm({...form,terms:event.target.value})}/>
        </label>
        <SettingSwitch label="자동 분류에 사용" description="새 파일이나 재처리하는 파일의 자동 분류 후보에 이 자료 유형을 포함합니다."
          checked={form.active} onChange={event=>setForm({...form,active:event.target.checked})}/>
      </>}
      <footer>
        <button type="button" disabled={busy} onClick={()=>dialog.current?.close()}>취소</button>
        <button className="primary" disabled={busy}>{id?'변경사항 저장':'자료 유형 추가'}</button>
      </footer>
    </form>
    </dialog>
    {status && !status.error && <p role="status">{status.message}</p>}
  </section>;
}
