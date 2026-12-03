import { useContext, useState } from 'react';
import { CatalogTypes } from './catalog-fields';
import { api, post } from './drive-api';

const blank = {name:'', description:'', terms:'', active:true};

export function DocumentTypeSettings({onSaved}: {onSaved: (types: React.ContextType<typeof CatalogTypes>)=>void}) {
  const definitions = useContext(CatalogTypes);
  const [id,setId] = useState('');
  const [form,setForm] = useState(blank);
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState<{message:string; error?:boolean}>();

  return <section className="admin document-type-settings">
    <h2>자료 유형</h2>
    <p>모든 문서 공간에 공통 적용됩니다. 분류 단어는 새로 올리거나 선택해 재처리한 문서에 적용됩니다.</p>
    <form onSubmit={async event=>{
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setStatus(undefined);
      try {
        const saved = await post('admin/document-types'+(id ? '/'+encodeURIComponent(id) : ''),{
          ...form, terms:form.terms.split(/\r?\n/).map(term=>term.trim()).filter(Boolean),
        });
        onSaved(await api('document-types'));
        setId(saved.id);
        setStatus({message:'자료 유형을 저장했습니다.'});
      } catch (error) {
        setStatus({message:(error as Error).message,error:true});
      } finally { setBusy(false); }
    }}>
      <label>편집할 자료 유형
        <select className="form-select" value={id} disabled={busy} onChange={event=>{
          const next = definitions.find(type=>type.id===event.target.value);
          setId(event.target.value);
          setStatus(undefined);
          setForm(next ? {...next,terms:next.terms.join('\n')} : blank);
        }}>
          <option value="">새 자료 유형</option>
          {definitions.map(type=><option key={type.id} value={type.id}>{type.name}{type.active?'':' (비활성)'}</option>)}
        </select>
      </label>
      <label>유형명<input required maxLength={80} value={form.name} onChange={event=>setForm({...form,name:event.target.value})}/></label>
      <label>설명<input required maxLength={500} value={form.description} onChange={event=>setForm({...form,description:event.target.value})}/></label>
      {id!=='unclassified' && <>
        <label>분류 단어 (한 줄에 하나, 최대 30개)
          <textarea rows={5} value={form.terms} onChange={event=>setForm({...form,terms:event.target.value})}/>
        </label>
        <label className="catalog-toggle"><input type="checkbox" checked={form.active} onChange={event=>setForm({...form,active:event.target.checked})}/>자동 분류에 사용</label>
      </>}
      <button className="primary" disabled={busy}>자료 유형 저장</button>
    </form>
    {status && <p role={status.error?'alert':'status'}>{status.message}</p>}
  </section>;
}
