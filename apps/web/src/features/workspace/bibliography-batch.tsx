import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../shared/api/drive-api';
import { LoadingStatus } from './loading-status';

type Format = 'epub' | 'pdf';
type Candidate = { id: string; name: string; location: string[] };

export function BibliographyBatch({ close, enqueue }: {
  close: () => void;
  enqueue: (ids: string[]) => Promise<void>;
}) {
  const {label} = useDriveLocale();
  const modal = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [format, setFormat] = useState<Format>('epub');
  const [candidates, setCandidates] = useState<Candidate[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { modal.current?.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({format,limit:'5'});
    api('admin/catalog/bibliography-candidates?' + params, {signal:controller.signal})
      .then((response:{candidates:Candidate[]})=>{
        if (!controller.signal.aborted) setCandidates(response.candidates);
      })
      .catch((failure:Error)=>{
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [format]);

  return <dialog ref={modal} aria-labelledby={title} className="bibliography-dialog" onClose={close}
    onCancel={event=>{if (busy) event.preventDefault();}}>
    <form onSubmit={async event=>{
      event.preventDefault();
      if (busy || !selected.length) return;
      setBusy(true);
      setError('');
      try {
        await enqueue(selected);
        modal.current?.close();
      } catch (failure) {
        setError((failure as Error).message);
        setBusy(false);
      }
    }}>
      <header><h2 id={title}>{label('형식별 서지 재처리','Reprocess bibliography by format')}</h2></header>
      <label>{label('파일 형식','File format')}
        <Dropdown value={format} disabled={busy} onChange={event=>{
          setCandidates(undefined);
          setSelected([]);
          setError('');
          setFormat(event.currentTarget.value === 'pdf' ? 'pdf' : 'epub');
        }}><option value="epub">EPUB</option><option value="pdf">PDF</option></Dropdown>
      </label>
      {!candidates && !error && <LoadingStatus>{label('재처리 후보를 불러오는 중…','Loading candidates…')}</LoadingStatus>}
      {candidates?.length === 0 && <p>{label('재처리할 후보가 없습니다.','No files to reprocess.')}</p>}
      {!!candidates?.length && <fieldset disabled={busy}>
        <legend>{label('재처리할 파일 선택','Choose files to reprocess')}</legend>
        {candidates.map(({id,name,location})=><label key={id} className="bibliography-candidate">
          <input type="checkbox" checked={selected.includes(id)}
            onChange={event=>{
              const checked = event.currentTarget.checked;
              setSelected(previous=>checked ? [...previous,id] : previous.filter(selectedId=>selectedId!==id));
            }} />
          <span>{name}<small>{location.join(' / ')}</small></span>
        </label>)}
      </fieldset>}
      {error && <p role="alert"><UiMessage text={error}/></p>}
      <footer>
        <button type="button" disabled={busy} onClick={()=>modal.current?.close()}>{label('닫기','Close')}</button>
        <button className="primary" disabled={busy || !selected.length}>{label(`선택한 ${selected.length}개 재처리`,`Reprocess ${selected.length} selected`)}</button>
      </footer>
    </form>
  </dialog>;
}
