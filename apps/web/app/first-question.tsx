import { LoadingStatus } from './loading-status';
import { useEffect, useId, useRef, useState } from 'react';
import { CloseButton } from './workspace-buttons';
import { ChevronDown } from 'lucide-react';
import { useDriveLocale } from './drive-language';
import plugin from './chatgpt-plugin.json';
import { api } from './drive-api';

type Status = {
  connection: 'verified' | 'approved' | 'unconnected';
  document: {
    id: string;
    name: string;
    state: 'ready' | 'pending' | 'empty' | 'failed' | 'disabled';
  } | null;
};
const explanation = {
  pending: '본문과 색인을 준비하고 있습니다.',
  ready: '질문 가능',
  empty: '이 파일에서 읽을 수 있는 본문을 찾지 못했습니다.',
  failed: '문서 처리가 실패했습니다. 관리자에게 재처리를 요청하세요.',
  disabled: '관리자가 질문 검색용 모델을 설정해야 합니다.',
};
export function FirstQuestion({
  fileId,
  reveal = 0,
  overlay = false,
  clear,
}: {
  fileId: string;
  reveal?: number;
  overlay?: boolean;
  clear: () => void;
}) {
  const {label} = useDriveLocale();
  const bodyId = useId();
  const [expanded,setExpanded] = useState(reveal>0);
  useEffect(()=>{if (reveal>0) setExpanded(true);},[reveal]);
  const [status, setStatus] = useState<Status>();
  const [message, setMessage] = useState('');
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    async function check() {
      if (running || controller.signal.aborted) return;
      running = true;
      clearTimeout(timer);
      try {
        const data: Status = await api(
          'question-status' +
            (fileId ? '?file=' + encodeURIComponent(fileId) : ''),
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setStatus(data);
          setMessage('');
          if (data.document?.state === 'pending')
            timer = setTimeout(check, 4000);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setStatus(undefined);
          setMessage((e as Error).message);
        }
      } finally {
        running = false;
      }
    }
    void check();
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', check);
    };
  }, [fileId, retry]);
  const doc = status?.document;
  const visible = Boolean(fileId || message || (status && status.connection !== 'verified'));
  const panel = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog = panel.current;
    if (!dialog || !expanded || !visible || !overlay) return;
    dialog.showModal();
    return () => dialog.close();
  },[expanded,visible,overlay]);
  if (!visible) return null;
  const prompt = doc
    ? 'Cibo Drive에서 파일 ID ' +
      doc.id +
      '인 문서의 핵심 세 가지를 요약하고 각 근거의 원문 링크를 보여줘.'
    : '';
  async function copyQuestion() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch {
      setMessage('위 질문을 선택해 복사하세요.');
    }
  }
  const content = (
    <div className="first-question-body" id={overlay ? undefined : bodyId}>
        <div>
          <strong>{doc ? doc.name : 'ChatGPT로 내 문서에 질문하기'}</strong>
          {doc?.state === 'pending' ? <LoadingStatus>{explanation.pending}</LoadingStatus> : <p role="status">
            {doc
              ? explanation[doc.state]
              : fileId
                ? message || '문서 상태 확인 중…'
                : '편집자는 파일을 업로드하세요. 기존 파일은 작업 메뉴의 ‘이 문서에 질문하기’로 시작할 수 있습니다.'}
          </p>}
        </div>
        {status && (
          <small>
            {status.connection === 'verified'
              ? '이 계정에서 ChatGPT 문서 조회 성공'
              : status.connection === 'approved'
                ? '읽기 승인 완료 · 첫 문서 조회 대기'
                : 'ChatGPT 읽기 연결 필요'}
          </small>
        )}
        {doc?.state === 'ready' && (
          <div className="first-question-prompt">
            <p>{prompt}</p>
            <button type="button" onClick={copyQuestion}>
              {copied ? '복사됨' : '질문 복사'}
            </button>
          </div>
        )}
        <a
          onClick={() => {
            if (doc?.state === 'ready') void copyQuestion();
          }}
          href={'https://chatgpt.com/plugins/plugin_' + plugin.appId}
          target="_blank"
          rel="noopener noreferrer"
        >
          {doc?.state === 'ready'
            ? '질문 복사하고 ChatGPT 열기'
            : 'ChatGPT에서 연결'}
        </a>
        {doc?.state === 'ready' && (
          <small>
            처음에는 같은 Google 계정으로 읽기 권한을 승인하세요. ‘채팅에서 사용해
            보기’에서 질문을 보내고 답변의 출처 링크를 여세요.
          </small>
        )}
        {doc && ['failed', 'disabled', 'empty'].includes(doc.state) && (
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            상태 새로고침
          </button>
        )}
        {fileId && (
          <button type="button" onClick={clear}>
            안내 닫기
          </button>
        )}
        {message && (
          <div role="alert">
            {message}{' '}
            <button type="button" onClick={() => setRetry((n) => n + 1)}>
              다시 확인
            </button>
          </div>
        )}
      </div>
  );
  return (
    <section className="first-question" data-expanded={expanded} aria-label="ChatGPT 첫 질문">
      <button className="first-question-toggle" type="button" aria-haspopup={overlay ? 'dialog' : undefined} aria-controls={bodyId} aria-expanded={expanded}
        onClick={()=>setExpanded(value=>!value)}>
        {label('첫 질문','First question')}<ChevronDown size={16} aria-hidden="true" />
      </button>
      {overlay ? <dialog ref={panel} id={bodyId} className="first-question-dialog"
        aria-labelledby={bodyId+'-title'}
        onCancel={event=>{event.preventDefault();setExpanded(false);}}
        onClick={event=>{
          if(event.target!==event.currentTarget)return;
          const box=event.currentTarget.getBoundingClientRect();
          if(event.clientX<box.left || event.clientX>box.right || event.clientY<box.top || event.clientY>box.bottom) setExpanded(false);
        }}>
        <header><h2 id={bodyId+'-title'}>{label('첫 질문','First question')}</h2>
          <CloseButton autoFocus label={label('닫기','Close')} onClick={()=>setExpanded(false)}/>
        </header>
        {content}
      </dialog> : content}
    </section>
  );
}
