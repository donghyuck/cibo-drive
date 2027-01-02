import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import {EditButton} from '../../shared/ui/workspace-buttons';
import { useContext, useRef, useState } from 'react';
import { CatalogTypes } from '../workspace/catalog-fields';
import { api, post } from '../../shared/api/drive-api';

const blank = {name:'', description:'', terms:'', active:true};

export function DocumentTypeSettings({onSaved}: {onSaved: (types: React.ContextType<typeof CatalogTypes>)=>void}) {
  const {t:localizedUi}=useUiLocale();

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
    <h2><LocalizedUiText id="ui.document-types"/></h2>
    <p><LocalizedUiText id="ui.applies-across-all-document-workspaces-classification"/></p>
    <section className="operation-block">
      <header><h3><LocalizedUiText id="ui.registered-document-types"/></h3><button type="button" disabled={busy} onClick={()=>choose('')}><LocalizedUiText id="ui.add-document-type"/></button></header>
      <div className="operation-column-head" aria-hidden="true"><span><LocalizedUiText id="ui.document-types"/></span><span><LocalizedUiText id="ui.status"/></span><span><LocalizedUiText id="ui.actions"/></span></div>
      <ul className="operation-list operation-columns">{definitions.map(type=><li key={type.id}>
        <div><strong>{type.name}</strong><small>{type.description}</small></div>
        <span className="operation-state">{type.active?localizedUi("ui.used-2"):localizedUi("ui.inactive-2")}</span>
        <EditButton label={type.name + localizedUi("ui.edit-3")} disabled={busy} onClick={()=>choose(type.id)}/>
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
      <h3 id="type-editor-title">{id?localizedUi("ui.edit-document-type"):localizedUi("ui.new-document-type")}</h3>
      {status?.error && <p role="alert"><UiMessage text={status.message}/></p>}
      <label><LocalizedUiText id="ui.type-name"/><input autoFocus required maxLength={80} value={form.name} onChange={event=>setForm({...form,name:event.target.value})}/></label>
      <label><LocalizedUiText id="ui.description"/><input required maxLength={500} value={form.description} onChange={event=>setForm({...form,description:event.target.value})}/></label>
      {id!=='unclassified' && <>
        <label><LocalizedUiText id="ui.classification-terms-one-per-line-up"/><textarea rows={5} value={form.terms} onChange={event=>setForm({...form,terms:event.target.value})}/>
        </label>
        <SettingSwitch label={localizedUi("ui.use-for-automatic-classification")} description={localizedUi("ui.include-this-type-as-an-automatic")}
          checked={form.active} onChange={event=>setForm({...form,active:event.target.checked})}/>
      </>}
      <footer>
        <button type="button" disabled={busy} onClick={()=>dialog.current?.close()}><LocalizedUiText id="ui.cancel"/></button>
        <button className="primary" disabled={busy}>{id?localizedUi("ui.save-changes"):localizedUi("ui.add-document-type")}</button>
      </footer>
    </form>
    </dialog>
    {status && !status.error && <p role="status"><UiMessage text={status.message}/></p>}
  </section>;
}
