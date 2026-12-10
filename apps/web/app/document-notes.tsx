'use client';

import {useEffect,useState} from 'react';
import {UserRound} from 'lucide-react';
import {api,post} from './drive-api';
import {LoadingImage} from './loading-image';

export type DocumentNote={
  id:string;fileId:string;fileName:string;authorId:string|null;author:string|null;authorPicture?:string|null;
  title:string;body:string;sourceUrl:string|null;createdAt:string;updatedAt:string;
};
export const noteHref=(id:string)=>'/notes?'+new URLSearchParams({id});

const noteCreationDate=new Intl.DateTimeFormat('ko-KR',{dateStyle:'medium',timeZone:'Asia/Seoul'});

export function NoteContent({note}:{note:DocumentNote}) {
  const author=note.author?.trim();
  const authorLabel=author?.includes('@') && !author.startsWith('@') ? '@'+author.split('@')[0] : author;
  const createdAt=note.createdAt ? new Date(note.createdAt) : undefined;
  return <>
    <p className="document-note-body">{note.body}</p>
    {note.sourceUrl && <a href={note.sourceUrl} target="_blank" rel="noreferrer">출처 열기</a>}
    <div className="document-note-meta">
      <span className="document-note-author" title={author}>
        <span className="document-note-avatar" aria-hidden="true">
          <span className="document-note-avatar-fallback">
            {author ? Array.from(author.replace(/^@/,''))[0]?.toLocaleUpperCase() : <UserRound size={14}/>}
          </span>
          {note.authorPicture && <LoadingImage src={note.authorPicture} alt="" width={26} height={26}
            loading="lazy" referrerPolicy="no-referrer"/>}
        </span>
        <span className="document-note-author-name">{authorLabel || '작성자 정보 없음'}</span>
      </span>
      {createdAt && Number.isFinite(createdAt.getTime()) &&
        <time dateTime={note.createdAt} aria-label={`생성일 ${noteCreationDate.format(createdAt)}`}>{noteCreationDate.format(createdAt)}</time>}
    </div>
  </>;
}

export function DocumentNotes({fileId,accountId,writable,admin,onChanged}:{fileId:string;accountId:string;writable:boolean;admin:boolean;onChanged:(count:number)=>void}) {
  const [notes,setNotes]=useState<DocumentNote[]>();
  const [form,setForm]=useState<{note?:DocumentNote}>();
  const [removing,setRemoving]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const path='files/'+fileId+'/notes';
  useEffect(()=>{
    const controller=new AbortController();
    api(path,{signal:controller.signal}).then(setNotes).catch(err=>{if(!controller.signal.aborted)setError(err.message)});
    return ()=>controller.abort();
  },[path]);
  async function mutate(action:()=>Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      setForm(undefined);setRemoving('');
      const updated:DocumentNote[]=await api(path);
      setNotes(updated);onChanged(updated.length);
    }
    catch(err){setError((err as Error).message)}
    finally{setBusy(false)}
  }
  return <section className="document-notes" aria-label="문서 노트">
    <header><h3>문서 노트</h3>{writable && !form && <button type="button" onClick={()=>setForm({})}>노트 추가</button>}</header>
    {error && <p role="alert">{error}</p>}
    {form && <form onSubmit={event=>{
      event.preventDefault();
      const data=new FormData(event.currentTarget);
      const fields=Object.fromEntries(data);
      void mutate(()=>form.note?api('notes/'+form.note.id,{method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...fields,expectedUpdatedAt:form.note.updatedAt})}):post(path,fields));
    }}>
      <label>제목<input name="title" maxLength={160} required defaultValue={form.note?.title}/></label>
      <label>본문<textarea name="body" maxLength={12000} rows={7} required defaultValue={form.note?.body}/></label>
      <label>출처 링크 (선택)<input name="sourceUrl" type="url" maxLength={2048} defaultValue={form.note?.sourceUrl??''}/></label>
      <button disabled={busy}>저장</button>
      <button type="button" disabled={busy} onClick={()=>setForm(undefined)}>취소</button>
    </form>}
    {!notes && !error && <p role="status">문서 노트를 불러오는 중…</p>}
    {notes?.length===0 && !form && <p>아직 노트가 없습니다.</p>}
    {notes?.map(note=><details key={note.id} open={notes.length===1 || undefined}>
      <summary>{note.title}</summary>
      <NoteContent note={note}/>
      <footer>
        <a href={noteHref(note.id)} target="_blank" rel="noreferrer">노트 열기</a>
        {writable && (admin || note.authorId===accountId) && <>
          <button type="button" disabled={busy} onClick={()=>setForm({note})}>수정</button>
          {removing===note.id?<><button type="button" disabled={busy} onClick={()=>void mutate(()=>api('notes/'+note.id,{method:'DELETE'}))}>삭제 확인</button>
            <button type="button" disabled={busy} onClick={()=>setRemoving('')}>취소</button></>:
            <button type="button" disabled={busy} onClick={()=>setRemoving(note.id)}>삭제</button>}
        </>}
      </footer>
    </details>)}
  </section>;
}
