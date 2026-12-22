'use client';
import { UiMessage, UiText as LocalizedUiText } from '../drive-language';

import {useEffect,useState} from 'react';
import {api,filePreviewUrl} from '../drive-api';
import {NoteContent,type DocumentNote} from '../document-notes';

export default function NotePage() {
  const [note,setNote]=useState<DocumentNote>();
  const [error,setError]=useState('');
  useEffect(()=>{
    const id=new URLSearchParams(location.search).get('id');
    if (!id) {setError('노트 주소를 확인하세요.');return;}
    const controller=new AbortController();
    api('notes/'+encodeURIComponent(id),{signal:controller.signal}).then(setNote)
      .catch(err=>{if(!controller.signal.aborted)setError(err.message)});
    return ()=>controller.abort();
  },[]);
  return <main className="document-note-page">
    <a href="/">Cibo Drive</a>
    {error?<p role="alert"><UiMessage text={error}/></p>:!note?<p role="status"><LocalizedUiText id="ui.loading-document-notes"/></p>:
      <article><p>{note.fileName} <LocalizedUiText id="ui.document-notes-2"/></p><h1>{note.title}</h1>
        <NoteContent note={note}/><p><a href={filePreviewUrl(note.fileId)}><LocalizedUiText id="ui.open-document"/></a></p></article>}
  </main>;
}
