import { useEffect, useRef } from 'react';
import {
  ArrowDownToLine,
  BookOpen,
  Eye,
  FolderInput,
  FolderOpen,
  Pencil,
  MessageCircleQuestion,
  Trash2,
} from 'lucide-react';
import type { DriveItem } from './entry-tools';

export type FileAction = 'open' | 'question' | 'rename' | 'move' | 'trash';
export function FileActions({
  item,
  point,
  writable,
  close,
  choose,
}: {
  item: DriveItem;
  point: { x: number; y: number };
  writable: boolean;
  close: () => void;
  choose: (action: FileAction) => void;
}) {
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
      aria-label={item.name + ' 작업'}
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
        {item.folder ? '폴더 열기' : '미리보기'}
      </button>
      {!item.folder && /\.(pdf|epub|md)$/i.test(item.name) && (
        <a
          href={'/?' + new URLSearchParams({ read: '1', file: item.id })}
          target="_blank"
          rel="noopener noreferrer"
          onClick={close}
        >
          <BookOpen />
          전용 뷰어
        </a>
      )}
      {!item.folder && (
        <button onClick={() => choose('question')}>
          <MessageCircleQuestion />이 문서에 질문하기
        </button>
      )}
      {!item.folder && (
        <a
          href={'/api/files/' + encodeURIComponent(item.id)}
          download
          onClick={close}
        >
          <ArrowDownToLine />
          원본 다운로드
        </a>
      )}
      {writable && (
        <>
          <hr />
          <button onClick={() => choose('rename')}>
            <Pencil />
            이름 변경
          </button>
          <button onClick={() => choose('move')}>
            <FolderInput />
            폴더로 이동
          </button>
          <button className="trash-action" onClick={() => choose('trash')}>
            <Trash2 />
            휴지통으로 이동
          </button>
        </>
      )}
    </dialog>
  );
}
