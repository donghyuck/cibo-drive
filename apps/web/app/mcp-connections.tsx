import { useEffect, useState } from 'react';
import { Copy, Terminal, Plug2, Download, ExternalLink } from 'lucide-react';
import chatgptPlugin from './chatgpt-plugin.json';
import { api, post } from './drive-api';

type Connection = {
  id: string;
  name: string;
  expires_at: string;
  oauth?: boolean;
  originals?: boolean;
};
export function McpConnections({ canIssue, spaceId }: { canIssue: boolean; spaceId: number | null }) {
  const [approveOriginals, setApproveOriginals] = useState(false);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [name, setName] = useState(''),
    [secret, setSecret] = useState(''),
    [secretId, setSecretId] = useState('');
  const [endpoint, setEndpoint] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [client, setClient] = useState('cibo-chatgpt');
  const selectedEndpoint = client==='cibo-knowledge' ? endpoint.replace(/\/mcp$/, '/knowledge-mcp') : endpoint;
  const command = `codex mcp add cibo-drive-oauth --url '${endpoint}' --oauth-client-id cibo-codex`;
  function copy(value: string, notification: string) {
    return action(async () => {
      await navigator.clipboard.writeText(value);
      setMessage(notification);
    });
  }
  async function refresh() {
    setConnections(await api('mcp-tokens'));
  }
  useEffect(() => {
    setEndpoint(location.origin + '/api/mcp');
    if(canIssue) void refresh().catch((e) => setMessage(e.message));
  }, [canIssue]);
  async function action(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin mcp-connections">
      <h1>AI Agent 연결</h1>
      <p>
        MCP를 지원하는 앱에서 내 문서 공간을 검색하고 파일 본문과 출처를 읽을 수
        있습니다.
      </p>
      <section className="mcp-card connection-instructions" aria-labelledby="chatgpt-first-connection">
        <h2 id="chatgpt-first-connection">ChatGPT 플러그인 설치 및 연결</h2>
        <p>ChatGPT의 플러그인 화면에서 Cibo Drive 설치 파일을 추가하면 브라우저에서 연결하여 바로 사용할 수 있습니다.</p>
        <div className="connection-actions">
          <a className="chatgpt-connect primary" href={`/downloads/cibo-drive-${chatgptPlugin.packageVersion}.zip`} download><Download size={16} aria-hidden="true"/>플러그인 ZIP 다운로드 · {chatgptPlugin.packageVersion}</a>
          <a className="chatgpt-connect connection-secondary" href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer"><ExternalLink size={16} aria-hidden="true"/>ChatGPT 플러그인 열기</a>
        </div>
        <ol>
          <li>위의 <strong>플러그인 ZIP 다운로드</strong>를 클릭하여 설치 파일을 저장하세요. 압축을 풀 필요가 없습니다.</li>
          <li>ChatGPT 왼쪽 메뉴 <strong>플러그인 → 추가 → 플러그인 압축 파일 업로드</strong>를 선택하세요.</li>
          <li>다운로드한 ZIP 파일을 선택하고 <strong>플러그인 추가</strong>를 클릭하세요.</li>
          <li>추가한 Cibo Drive 플러그인의 앱 연결을 선택한 뒤 Cibo Drive에 로그인하고 문서 읽기 권한을 승인하세요.</li>
          <li><strong>채팅에서 사용해 보기</strong>를 선택하거나 채팅 입력창에서 Cibo Drive를 선택해 “팀 자료에서 최근 프로젝트 문서를 찾아 근거와 원문 링크를 알려줘”라고 질문해 보세요.</li>
        </ol>
        {!canIssue&&<p role="note">팀 문서를 연결하려면 관리자의 계정 승인과 팀 공간 접근 권한이 필요합니다.</p>}
        <p>이미 Cibo Drive 플러그인을 추가했다면 다시 설치할 필요가 없습니다. ChatGPT의 플러그인 관리에서 등록한 카드를 열고 연결 상태를 확인하세요.</p>
        <a className="chatgpt-connect connection-secondary" href={`https://chatgpt.com/plugins/plugin_${chatgptPlugin.appId}`} target="_blank" rel="noopener noreferrer">
          <Plug2 size={16} aria-hidden="true" /> ChatGPT에서 연결
        </a>
      </section>
      <details className="mcp-help">
        <summary>폴더 생성 및 파일 업로드 승인</summary>
        <p>편집자와 관리자는 별도 OAuth 연결에서 <code>documents:read documents:write</code>를 요청한 뒤 쓰기 동의란을 선택하세요. 기존 읽기 연결은 계속 사용할 수 있습니다.</p>
        <p>원본이 필요하면 연결 승인 시 원본 다운로드를 허용하세요. 모든 형식의 파일을 주고받으려면 HTTPS로 직접 다운로드·업로드할 수 있는 앱이 필요합니다.</p>
      </details>
      <details className="mcp-card mcp-help connection-instructions">
        <summary>다른 AI 앱 또는 직접 MCP 연결 설정</summary>
        <p>ChatGPT의 추가 → 사용자 지정 MCP 서버 추가를 이용하거나 다른 AI 앱에서 직접 연결할 때 아래 값을 사용하세요. 이 값들은 Cibo Drive에서 제공하는 공개 연결 정보입니다. ZIP 설치 방식에는 별도 입력이 필요 없습니다.</p>
        <label className="connection-client">연결할 앱
          <select value={client} onChange={event=>setClient(event.target.value)}>
            <option value="cibo-chatgpt">ChatGPT (직접 MCP 설정)</option>
            <option value="cibo-knowledge">Cibo Knowledge (읽기 전용)</option>
            <option value="cibo-claude">Claude</option>
            <option value="cibo-gemini">Gemini CLI</option>
            <option value="cibo-codex">Codex</option>
          </select>
        </label>
        <dl className="connection-field-list">
          {[
            ['서버 주소',selectedEndpoint,'MCP 서버 URL 또는 Endpoint'],
            ['연결 방식','Streamable HTTP','원격 HTTP 연결'],
            ['인증 방식','OAuth','브라우저 로그인 및 권한 승인'],
            ['클라이언트 ID',client,'앱별 공개 ID · 별도 발급 불필요'],
            ['권한 범위','documents:read','팀 문서 읽기 전용 Scope'],
          ].map(([title,value,description])=><div key={title}><dt>{title}<small>{description}</small></dt><dd><code>{value||'확인 중…'}</code><button type="button" disabled={!value||busy} aria-label={title+' 복사'} onClick={()=>void copy(value,title+'를 복사했습니다.')}><Copy size={15}/>복사</button></dd></div>)}
          <div><dt>클라이언트 시크릿</dt><dd>비워 두세요. 공개 OAuth 클라이언트입니다.</dd></div>
        </dl>
        <p>앱 이름은 Cibo Drive로 지정하고 저장한 뒤, 브라우저에서 로그인하고 읽기 권한을 승인하세요. 아이콘을 요청하면 <a href="/icon.png" download="cibo-drive.png">Cibo Drive 아이콘 다운로드</a>를 사용하세요.</p>
        <p>연결이 완료되면 앱에서 팀 폴더 목록 확인을 요청하세요. 수동 토큰을 요구하는 앱은 아래 수동 토큰 연결 안내를 이용하세요.</p>
      </details>
      <details className="mcp-card mcp-help mcp-codex">
        <summary><Terminal size={16} aria-hidden="true" /> Codex CLI 연결 (선택)</summary>
        <p>터미널에서 Codex CLI를 사용하는 경우에만 아래 명령으로 연결하세요.</p>
        <div className="mcp-command">
          <pre tabIndex={0} aria-label="Codex 등록 명령">
            <code>{endpoint ? command : '서버 주소를 확인하는 중…'}</code>
          </pre>
          <button
            className="primary"
            disabled={!endpoint || !canIssue || busy}
            onClick={() =>
              void copy(command, 'Codex 등록 명령을 복사했습니다.')
            }
          >
            <Copy size={16} /> 등록 명령 복사
          </button>
        </div>
        {canIssue ? (
          <ol>
            <li>명령을 터미널에서 실행합니다.</li>
            <li>
              열린 브라우저에서 로그인하고 <strong>읽기 권한 승인</strong>을
              선택합니다.
            </li>
            <li>
              Codex에서 <code>connection_status</code>를 실행해 연결을
              확인합니다.
            </li>
          </ol>
        ) : (
          <p>활성 계정과 문서 공간 접근 권한이 필요합니다.</p>
        )}
        <details className="mcp-help">
          <summary>다시 연결하거나 오류를 확인하려면</summary>
          <p>
            등록된 연결은 <code>codex mcp login cibo-drive-oauth</code>로 다시
            로그인할 수 있습니다. 90일 동안 갱신하지 않으면 다시 승인해야
            합니다.
          </p>
          <p>
            연결이 거부되면 서버 주소와 실행 상태를 확인하세요. 401은 다시
            로그인하고, 403은 계정과 공간 권한을 확인하세요.
          </p>
        </details>
      </details>
      <div role="status" className="mcp-message">
        {message}
      </div>
      <details className="mcp-card mcp-manual">
        <summary>
          <Plug2 size={18} aria-hidden="true" /> 수동 토큰으로 연결
        </summary>
        <ol className="mcp-steps">
          <li>
            <h2>연결 이름을 정하고 토큰을 발급하세요</h2>
            <p>
              토큰은 앱에 읽기 권한을 주는 연결용 비밀번호입니다. 앱마다
              구분하기 쉬운 이름을 쓰세요. 토큰은 30일간 유효합니다.
            </p>
            {!canIssue && (
              <p>
                발급하려면 활성 계정과 문서 공간 접근 권한이 필요합니다.
                관리자에게 권한을 요청하세요.
              </p>
            )}
            {canIssue && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void action(async () => {
                    const result = await post('mcp-tokens', {
                      spaceId,
                      name: name.trim(), approveOriginals,
                    });
                    setSecret(result.token);
                    setSecretId(result.id);
                    setName('');
                    setApproveOriginals(false);
                    await refresh();
                  });
                }}
              >
                <label>
                  연결 이름
                  <input
                    maxLength={64}
                    required
                    value={name}
                    placeholder="예: MCP Inspector"
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label><input type="checkbox" checked={approveOriginals} onChange={e => setApproveOriginals(e.target.checked)} />팀 문서의 원본 파일 다운로드 허용 (모든 형식)</label>
                <button className="primary" disabled={busy || !name.trim()}>
                  읽기 전용 토큰 발급
                </button>
              </form>
            )}
            {secret && (
              <div>
                <label>
                  발급된 토큰 · 지금 복사하세요
                  <input
                    type="password"
                    readOnly
                    value={secret}
                    autoComplete="off"
                  />
                </label>
                <button
                  onClick={() =>
                    void action(async () => {
                      await navigator.clipboard.writeText(secret);
                      setMessage('토큰을 복사했습니다.');
                    })
                  }
                >
                  토큰 복사
                </button>
                <button onClick={() => setSecret('')}>토큰 숨기기</button>
                <p>
                  이 화면을 닫으면 토큰을 다시 복사할 수 없습니다. 분실하면
                  아래에서 연결을 해제하고 새 토큰을 발급하세요.
                </p>
              </div>
            )}
          </li>
          <li>
            <h2>사용할 앱에서 MCP 서버를 추가하세요</h2>
            <p>
              앱의 MCP 설정에서 연결 방식은 <strong>Streamable HTTP</strong>를
              선택하고 아래 서버 주소를 붙여 넣으세요.
            </p>
            <div className="mcp-endpoint">
              <label>
                서버 주소
                <input readOnly value={endpoint} />
              </label>
              <button
                disabled={!endpoint || busy}
                onClick={() =>
                  void action(async () => {
                    await navigator.clipboard.writeText(endpoint);
                    setMessage('서버 주소를 복사했습니다.');
                  })
                }
              >
                주소 복사
              </button>
            </div>
            <p>
              인증 방식은 <strong>Bearer Token</strong>을 선택하고 복사한 토큰
              값만 입력하세요.
            </p>
            <details>
              <summary>앱에 HTTP 헤더 입력란만 있나요?</summary>
              <p>
                헤더 이름에 <code>Authorization</code>, 값에 <code>Bearer</code>
                와 공백 한 칸, 발급받은 토큰을 차례로 입력하세요.
              </p>
            </details>
          </li>
          <li>
            <h2>폴더 목록으로 연결을 확인하세요</h2>
            <p>
              앱에서 연결한 뒤 <code>list_folder</code>를 인자 없이 실행하세요.
              팀 문서 공간의 폴더와 파일 목록이 표시되면 연결된 것입니다.
            </p>
          </li>
        </ol>
      </details>
      <section
        className="mcp-card mcp-current"
        aria-labelledby="current-connections"
      >
        <h2 id="current-connections">
          내 연결 <span>{connections.length}개</span>
        </h2>
        <p>
          사용을 마친 앱은 연결을 해제하세요. 해당 토큰은 즉시 사용할 수 없게
          됩니다.
        </p>
        {connections.length === 0 ? (
          <p>발급된 연결이 없습니다.</p>
        ) : (
          connections.map((c) => (
            <div className="mcp-row" key={c.id}>
              <div>
                <strong>{c.name}</strong>
                <small>
                  {c.oauth ? '브라우저 로그인' : '수동 토큰'}{c.originals && ' · 원본 다운로드 허용'} ·{' '}
                  {new Date(c.expires_at).toLocaleDateString('ko-KR')}{' '}
                  {c.oauth ? '미사용 시 만료' : '만료'}
                </small>
              </div>
              <button
                disabled={busy}
                aria-label={c.name + ' 연결 해제'}
                onClick={() =>
                  void action(async () => {
                    await api('mcp-tokens/' + c.id, { method: 'DELETE' });
                    if (c.id === secretId) setSecret('');
                    await refresh();
                    setMessage('연결이 해제됐습니다.');
                  })
                }
              >
                연결 해제
              </button>
            </div>
          ))
        )}
      </section>
    </section>
  );
}
