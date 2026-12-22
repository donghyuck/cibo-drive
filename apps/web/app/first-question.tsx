import { UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from './drive-language';
import { LoadingStatus } from './loading-status';
import { useEffect, useId, useRef, useState } from 'react';
import { CloseButton } from './workspace-buttons';
import { ChevronDown } from 'lucide-react';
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
  const {t:localizedUi}=useUiLocale();

  const {label,text:localize} = useDriveLocale();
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
    ? label(`Cibo Drive에서 파일 ID ${doc.id}인 문서의 핵심 세 가지를 요약하고 각 근거의 원문 링크를 보여줘.`,`Summarize three key points in the Cibo Drive document with file ID ${doc.id} and show the original source links for each.`)
    : '';
  async function copyQuestion() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch {
      setMessage(label('위 질문을 선택해 복사하세요.','Select and copy the question above.'));
    }
  }
  const content = (
    <div className="first-question-body" id={overlay ? undefined : bodyId}>
        <div>
          <strong>{doc ? doc.name : localizedUi("ui.ask-chatgpt-about-my-documents")}</strong>
          {doc?.state === 'pending' ? <LoadingStatus>{localize(explanation.pending)}</LoadingStatus> : <p role="status">
            {doc
              ? localize(explanation[doc.state])
              : fileId
                ? localize(message) || localizedUi("ui.checking-document-status")
                : localizedUi("ui.editors-can-upload-files-start-with")}
          </p>}
        </div>
        {status && (
          <small>
            {status.connection === 'verified'
              ? localizedUi("ui.chatgpt-document-lookup-succeeded-for-this")
              : status.connection === 'approved'
                ? localizedUi("ui.read-approval-complete-awaiting-first-document")
                : localizedUi("ui.chatgpt-read-connection-required")}
          </small>
        )}
        {doc?.state === 'ready' && (
          <div className="first-question-prompt">
            <p>{prompt}</p>
            <button type="button" onClick={copyQuestion}>
              {copied ? localizedUi("ui.copied") : localizedUi("ui.copy-question")}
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
            ? localizedUi("ui.copy-question-and-open-chatgpt")
            : localizedUi("ui.connect-in-chatgpt")}
        </a>
        {doc?.state === 'ready' && (
          <small><LocalizedUiText id="ui.first-approve-read-access-with-the"/></small>
        )}
        {doc && ['failed', 'disabled', 'empty'].includes(doc.state) && (
          <button type="button" onClick={() => setRetry((n) => n + 1)}><LocalizedUiText id="ui.refresh-status"/></button>
        )}
        {fileId && (
          <button type="button" onClick={clear}><LocalizedUiText id="ui.close-guide"/></button>
        )}
        {message && (
          <div role="alert">
            {message}{' '}
            <button type="button" onClick={() => setRetry((n) => n + 1)}><LocalizedUiText id="ui.check-again"/></button>
          </div>
        )}
      </div>
  );
  return (
    <section className="first-question" data-expanded={expanded} aria-label={localizedUi("ui.first-chatgpt-question")}>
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
