import { useDriveLocale as useUiLocale, UiText as LocalizedUiText } from '../../shared/i18n/drive-language';
import {LabelButton} from './drive-labels';
import { useEffect, useRef } from 'react';
import {
  ArrowDownToLine,
  BookOpen,
  Eye, Info, Link, Share2,
  FolderInput,
  FolderOpen,
  Pencil,
  MessageCircleQuestion,
  Unlink,
  Trash2,
} from 'lucide-react';
import type { DriveItem } from './entry-tools';

export type FileAction = 'open' | 'question' | 'rename' | 'move' | 'trash' | 'disconnect';
export function FileActions({
  item,
  point,
  writable,
  updateAllowed=writable,createAllowed=writable,deleteAllowed=writable,
  close,
  choose, details, copyLink, share,
}: {
  item: DriveItem;
  point: { x: number; y: number };
  writable: boolean;
  updateAllowed?:boolean;createAllowed?:boolean;deleteAllowed?:boolean;
  details?:()=>void;
  copyLink?:()=>void;
  share?:()=>void;
  close: () => void;
  choose: (action: FileAction) => void;
}) {
  const {t:localizedUi}=useUiLocale();

  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const panel = ref.current!;
    panel.showModal();
    const position = () => {
      panel.style.left =
        Math.max(
          8,
          Math.min(point.x, window.innerWidth - panel.offsetWidth - 8),
        ) + 'px';
      panel.style.top =
        Math.max(
          8,
          Math.min(point.y, window.innerHeight - panel.offsetHeight - 8),
        ) + 'px';
    };
    position();
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('resize', position);
      panel.close();
    };
  }, [point]);
  return (
    <dialog
      ref={ref}
      className="file-actions"
      aria-label={item.name + localizedUi("ui.actions-2")}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target !== ref.current) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        )
          close();
      }}
    >
      <button onClick={() => choose('open')}>
        {item.folder ? <FolderOpen /> : <Eye />}
        {item.folder ? localizedUi("ui.open-folder-2") : localizedUi("ui.preview")}
      </button>
      <LabelButton items={[item]} menu close={close}/>
      {details && <button onClick={()=>{details();close()}}><Info/><LocalizedUiText id="ui.details"/></button>}
      {share && !item.folder && <button onClick={()=>{share();close()}}><Share2/><LocalizedUiText id="ui.external-sharing"/></button>}
      {copyLink && !item.folder && <button onClick={()=>{copyLink();close()}}><Link/><LocalizedUiText id="ui.copy-link"/></button>}
      {!item.folder && /\.(pdf|epub|md)$/i.test(item.name) && (
        <a
          href={'/?' + new URLSearchParams({ read: '1', file: item.id })}
          target="_blank"
          rel="noopener noreferrer"
          onClick={close}
        >
          <BookOpen /><LocalizedUiText id="ui.dedicated-reader"/></a>
      )}
      {!item.folder && (
        <button onClick={() => choose('question')}>
          <MessageCircleQuestion /><LocalizedUiText id="ui.ask-about-this-document"/></button>
      )}
      {!item.folder && (
        <a
          href={'/api/files/' + encodeURIComponent(item.id)}
          download
          onClick={close}
        >
          <ArrowDownToLine /><LocalizedUiText id="ui.download-original"/></a>
      )}
      {(updateAllowed||deleteAllowed) && (
        <>
          <hr />
          {updateAllowed&&<button onClick={() => choose('rename')}>
            <Pencil /><LocalizedUiText id="ui.rename"/></button>}
          {updateAllowed&&createAllowed&&<button onClick={() => choose('move')}>
            <FolderInput /><LocalizedUiText id="ui.move-to-folder"/></button>}
          {updateAllowed&&(item.svn?.address || item.svn?.canDisconnect) && (
            <button onClick={() => choose('disconnect')}><Unlink /><LocalizedUiText id="ui.disconnect-svn"/></button>
          )}
          {deleteAllowed&&<button className="trash-action"  onClick={() => choose('trash')}>
            <Trash2 /><LocalizedUiText id="ui.move-to-trash"/></button>}
        </>
      )}
    </dialog>
  );
}
