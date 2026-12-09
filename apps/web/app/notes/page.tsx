'use client';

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
    {error?<p role="alert">{error}</p>:!note?<p role="status">문서 노트를 불러오는 중…</p>:
      <article><p>{note.fileName} · 문서 노트</p><h1>{note.title}</h1>
        <NoteContent note={note}/><p><a href={filePreviewUrl(note.fileId)}>문서 열기</a></p></article>}
  </main>;
}
