'use client';
import {useDriveAppearance} from '../../src/shared/theme/drive-theme';
import {ContentSkeleton} from '../../src/shared/ui/content-skeleton';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale } from '../../src/shared/i18n/drive-language';

import {useEffect,useState} from 'react';
import {api,filePreviewUrl} from '../../src/shared/api/drive-api';
import {NoteContent,type DocumentNote} from '../../src/features/reader/document-notes';

export default function NotePage() {
  const theme=useDriveAppearance();
  const {t}=useDriveLocale();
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
  return <main className="document-note-page" data-appearance={theme.appearance} style={theme.style}>
    <a href="/">Cibo Drive</a>
    {error?<p role="alert"><UiMessage text={error}/></p>:!note?<ContentSkeleton layout="article" label={t("ui.loading-document-notes")}/>:
      <article><p>{note.fileName} <LocalizedUiText id="ui.document-notes-2"/></p><h1>{note.title}</h1>
        <NoteContent note={note}/><p><a href={filePreviewUrl(note.fileId)}><LocalizedUiText id="ui.open-document"/></a></p></article>}
  </main>;
}
