import {ChatGPTWebGuide} from '../workspace/chatgpt-web-guide';
import {AssistantGuide, ConnectionPath} from '../workspace/assistant-guide';
import type {PluginCategory} from '../workspace/plugin-directory';
import {Accordion, Dropdown} from '../../shared/ui/ui-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from '../../shared/i18n/drive-language';
import { useEffect, useState } from 'react';
import { Copy, Terminal, Plug2, Download, ExternalLink } from 'lucide-react';
import chatgptPlugin from '../../shared/config/chatgpt-plugin.json';
import { api, post } from '../../shared/api/drive-api';

type Connection = {
  id: string;
  name: string;
  expires_at: string;
  oauth?: boolean;
  originals?: boolean;
  personal?: boolean;
};
export function McpConnections({ canIssue, spaceId, openPlugins }: { openPlugins:(category:PluginCategory)=>void; canIssue: boolean; spaceId: number | null }) {
  const {t:localizedUi,text:localize,label,language}=useUiLocale();

  const [approveOriginals, setApproveOriginals] = useState(false);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [name, setName] = useState(''),
    [secret, setSecret] = useState(''),
    [secretId, setSecretId] = useState('');
  const [endpoint, setEndpoint] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [client, setClient] = useState('cibo-chatgpt');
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
      <h1>{label('ChatGPT와 Claude 연결하기','Connect ChatGPT or Claude')}</h1>
      <p>{spaceId?label('먼저 자료가 있는 곳을 고르세요. 그다음 질문할 앱을 연결하면 돼요.','Choose where your files are, then connect the app you want to use.'):label('팀에 참여하지 않아도 허용한 개인 저장소와 메일, GitLab을 사용할 수 있어요.','Use your allowed personal storage, mail and GitLab without a team.')}</p>
      {spaceId && <ConnectionPath/>}
      <h2>{label('어디에 있는 자료를 찾고 싶나요?','Where are your files?')}</h2>
      <AssistantGuide team={!!spaceId} openPlugins={openPlugins}/>
      <section className="mcp-card connection-instructions" aria-labelledby="chatgpt-first-connection">
        <h2 id="chatgpt-first-connection"><LocalizedUiText id="ui.install-and-connect-the-chatgpt-plugin"/></h2>
        <p><LocalizedUiText id="public.connectSteps"/></p>
        <div className="connection-actions">
        <a className="chatgpt-connect primary" href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">
          <Plug2 size={16} aria-hidden="true" /> <LocalizedUiText id="ui.connect-in-chatgpt"/></a>
        </div>
        <p>{label('이미 연결했다면 ChatGPT에서 해당 계정을 선택하세요. 같은 계정은 ‘다시 연결’을, 다른 계정을 함께 쓰려면 ‘다른 계정 연결’을 선택하세요. 별칭은 연결을 구분하는 이름입니다.', 'If already connected, select the account in ChatGPT. Use Reconnect for the same account or Connect another account to add a second one. A nickname just identifies the connection.')}</p>
        <ChatGPTWebGuide/>
        <details><summary>{label('데스크톱에서 ZIP으로 시험하기','Test a ZIP on desktop')}</summary>
        <a className="chatgpt-connect connection-secondary" href={`/downloads/cibo-drive-${chatgptPlugin.packageVersion}.zip`} download><Download size={16}/><LocalizedUiText id="ui.download-plugin-zip"/> {chatgptPlugin.packageVersion}</a>
        <ol className="assistant-steps">
          <li>{label('다운로드한 ZIP은 압축을 풀지 마세요.','Download the plugin ZIP and leave it zipped.')}</li>
          <li>{label('ChatGPT에서 다음 메뉴를 차례로 눌러 받은 파일을 고르세요.','In ChatGPT, follow this path and choose the file you downloaded.')} <strong><LocalizedUiText id="ui.plugins-add-upload-plugin-archive"/></strong></li>
          <li>{label('데스크톱 전용으로 표시되면 데스크톱 앱에서 여세요. 웹에서 재인증해도 실행 환경은 바뀌지 않습니다. 회사 메일은 내 연결에서 열람을 켜세요.', 'If marked Desktop only, open the desktop app. Signing in again on the web will not change platform availability. Enable company mail reading in My connections.')}</li>
          <li>{label('새 채팅에서 Cibo Drive를 선택하고 위의 예시처럼 질문하세요.','Select Cibo Drive in a new chat and try the example above.')}</li>
        </ol></details>
      </section>
      <Accordion className="mcp-help" title={label('Claude에서 연결하려면?','How do I connect Claude?')}>
        <p>{label('Claude의 커넥터 설정에서 새 연결을 추가하세요. 이름은 Cibo Drive로 적고, 서버 주소에는 아래 주소를 복사해 넣으세요. 로그인한 뒤 읽기를 허용하세요.','Add a connector named Cibo Drive in Claude. Paste the address below and sign in with the same account to allow reading.')}</p>
        <div className="mcp-command"><code>{endpoint}</code><button type="button" disabled={!endpoint} onClick={()=>void copy(endpoint,label('주소를 복사했습니다.','Address copied.'))}><Copy size={15}/>{label('주소 복사','Copy address')}</button></div>
        <a className="ui-link" href="https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities" target="_blank" rel="noopener noreferrer">{label('Claude 공식 연결 안내','Claude connector guide')} <ExternalLink size={15}/></a>
        <p>{label('클라이언트 ID를 묻는다면 cibo-claude를 입력하세요.','If asked for a client ID, enter cibo-claude.')}</p>
      </Accordion>
      {spaceId && <Accordion className="mcp-help" title={<LocalizedUiText id="ui.approve-folder-creation-and-file-uploads"/>}>
        <p><LocalizedUiText id="ui.editors-and-administrators-can-request"/> <code>documents:read documents:write</code><LocalizedUiText id="ui.in-a-separate-oauth-connection-and"/></p>
        <p><LocalizedUiText id="ui.allow-original-downloads-when-approving-the"/></p>
      </Accordion>}
      <details className="mcp-card mcp-help connection-instructions">
        <summary><LocalizedUiText id="ui.other-ai-apps-or-direct-mcp"/></summary>
        <p><LocalizedUiText id="ui.use-these-values-for-chatgpt-add"/></p>
        {spaceId && <p>{label('Cibo Drive 하나로 팀 문서의 파일명과 본문을 검색하고 원문을 읽을 수 있어요. 검색만 필요하면 읽기 권한만 승인하세요.', 'Use Cibo Drive to search team files by name or content and read the source text. For search only, grant read access only.')}</p>}
        <p>{label('ChatGPT 웹은 위의 MCP 등록 안내에 따라 문서 읽기로 시작하세요. 다른 앱이 직접 입력을 요구할 때만 필요한 권한을 추가하세요. 메일 읽기는 mail:read, 개인 저장소 읽기는 storage:read, GitLab 읽기는 repository:read입니다.', 'Start with document reading for ChatGPT web. For other apps that require manual scopes, use mail:read for mail, storage:read for personal storage or repository:read for GitLab.')}</p>
        <label className="connection-client"><LocalizedUiText id="ui.app-to-connect"/><Dropdown value={client} onChange={event=>setClient(event.target.value)}>
            <option value="cibo-chatgpt"><LocalizedUiText id="ui.chatgpt-direct-mcp-setup"/></option>
            <option value="cibo-claude">Claude</option>
            <option value="cibo-gemini">Gemini CLI</option>
            <option value="cibo-codex">Codex</option>
          </Dropdown>
        </label>
        <dl className="connection-field-list">
          {[
            [localizedUi("ui.server-address"),endpoint,localizedUi("ui.mcp-server-url-or-endpoint")],
            [localizedUi("ui.connection-type"),'Streamable HTTP',localizedUi("ui.remote-http-connection")],
            [localizedUi("ui.authentication-method"),'OAuth',localizedUi("ui.browser-sign-in-and-permission-approval")],
            [localizedUi("ui.client-id"),client,localizedUi("ui.public-app-id-no-separate-issue")],
            [localizedUi("ui.scope"),'documents:read',spaceId ? localizedUi("ui.read-only-scope-for-team-documents") : label('기본 연결 상태 확인','Basic connection status')],
          ].map(([title,value,description])=><div key={title}><dt>{localize(title)}<small>{localize(description)}</small></dt><dd><code>{value||localizedUi("ui.checking-2")}</code><button type="button" disabled={!value||busy} aria-label={label(title+' 복사','Copy '+title)} onClick={()=>void copy(value,label(title+'를 복사했습니다.','Copied '+title+'.'))}><Copy size={15}/><LocalizedUiText id="ui.copy"/></button></dd></div>)}
          <div><dt><LocalizedUiText id="ui.client-secret"/></dt><dd><LocalizedUiText id="ui.leave-blank-this-is-a-public"/></dd></div>
        </dl>
        <p><LocalizedUiText id="ui.name-the-app-cibo-drive-save"/> <a href="/icon.png" download="cibo-drive.png"><LocalizedUiText id="ui.download-cibo-drive-icon"/></a><LocalizedUiText id="ui.text-6"/></p>
        <p>{spaceId?<LocalizedUiText id="ui.once-connected-ask-the-app-to"/>:label('연결이 완료되면 개인 GitLab 프로젝트 목록을 요청하세요.','After connecting, request your personal GitLab project list.')}</p>
      </details>
      <details className="mcp-card mcp-help mcp-codex">
        <summary><Terminal size={16} aria-hidden="true" /> <LocalizedUiText id="ui.codex-cli-connection-optional"/></summary>
        <p><LocalizedUiText id="ui.use-this-command-only-when-connecting"/></p>
        <div className="mcp-command">
          <pre tabIndex={0} aria-label={localizedUi("ui.codex-registration-command")}>
            <code>{endpoint ? command : localizedUi("ui.checking-server-address")}</code>
          </pre>
          <button
            className="primary"
            disabled={!endpoint || !canIssue || busy}
            onClick={() =>
              void copy(command, 'Codex 등록 명령을 복사했습니다.')
            }
          >
            <Copy size={16} /> <LocalizedUiText id="ui.copy-registration-command"/></button>
        </div>
        {canIssue ? (
          <ol>
            <li><LocalizedUiText id="ui.run-the-command-in-a-terminal"/></li>
            <li><LocalizedUiText id="ui.sign-in-in-the-opened-browser"/> <strong><LocalizedUiText id="ui.approve-read-access"/></strong><LocalizedUiText id="ui.text-7"/></li>
            <li><LocalizedUiText id="ui.in-codex-run"/> <code>{spaceId?'connection_status':'list_gitlab_projects'}</code><LocalizedUiText id="ui.to-verify-the-connection"/></li>
          </ol>
        ) : (
          <p><LocalizedUiText id="ui.an-active-account-and-document-workspace"/></p>
        )}
        <Accordion className="mcp-help" title={<LocalizedUiText id="ui.reconnect-or-troubleshoot"/>}>
          <p><LocalizedUiText id="ui.for-registered-connections-use"/> <code>codex mcp login cibo-drive-oauth</code><LocalizedUiText id="ui.to-sign-in-again-reapproval-is"/></p>
          <p><LocalizedUiText id="ui.if-connection-is-denied-check-the"/></p>
        </Accordion>
      </details>
      <div role="status" className="mcp-message">
        {message}
      </div>
      <details className="mcp-card mcp-manual">
        <summary>
          <Plug2 size={18} aria-hidden="true" /> <LocalizedUiText id="ui.connect-using-a-manual-token"/></summary>
        <ol className="mcp-steps">
          <li>
            <h2><LocalizedUiText id="ui.name-your-connection-and-issue-a"/></h2>
            <p><LocalizedUiText id="ui.a-token-is-a-connection-password"/></p>
            {!canIssue && (
              <p><LocalizedUiText id="ui.issuing-a-token-requires-an-active"/></p>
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
                <label><LocalizedUiText id="ui.connection-name"/><input
                    maxLength={64}
                    required
                    value={name}
                    placeholder={localizedUi("ui.e-g-mcp-inspector")}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                {spaceId && <label><input type="checkbox" checked={approveOriginals} onChange={e => setApproveOriginals(e.target.checked)} /><LocalizedUiText id="ui.allow-downloading-original-team-files-all"/></label>}
                <button className="primary" disabled={busy || !name.trim()}><LocalizedUiText id="ui.issue-read-only-token"/></button>
              </form>
            )}
            {secret && (
              <div>
                <label><LocalizedUiText id="ui.issued-token-copy-now"/><input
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
                ><LocalizedUiText id="ui.copy-token"/></button>
                <button onClick={() => setSecret('')}><LocalizedUiText id="ui.hide-token"/></button>
                <p><LocalizedUiText id="ui.you-cannot-copy-the-token-again"/></p>
              </div>
            )}
          </li>
          <li>
            <h2><LocalizedUiText id="ui.add-an-mcp-server-in-your"/></h2>
            <p><LocalizedUiText id="ui.in-the-app-s-mcp-settings"/> <strong>Streamable HTTP</strong><LocalizedUiText id="ui.and-paste-the-server-address-below"/></p>
            <div className="mcp-endpoint">
              <label><LocalizedUiText id="ui.server-address"/><input readOnly value={endpoint} />
              </label>
              <button
                disabled={!endpoint || busy}
                onClick={() =>
                  void action(async () => {
                    await navigator.clipboard.writeText(endpoint);
                    setMessage('서버 주소를 복사했습니다.');
                  })
                }
              ><LocalizedUiText id="ui.copy-address"/></button>
            </div>
            <p><LocalizedUiText id="ui.for-authentication-choose"/> <strong>Bearer Token</strong><LocalizedUiText id="ui.and-enter-only-the-copied-token"/></p>
            <details>
              <summary><LocalizedUiText id="ui.does-your-app-only-have-http"/></summary>
              <p><LocalizedUiText id="ui.enter"/> <code>Authorization</code><LocalizedUiText id="ui.as-the-header-name-and"/> <code>Bearer</code><LocalizedUiText id="ui.followed-by-one-space-and-the"/></p>
            </details>
          </li>
          <li>
            <h2>{spaceId?localizedUi("ui.verify-connection-with-the-folder-list"):label('프로젝트 목록으로 연결 확인','Verify the connection with the project list')}</h2>
            <p>{spaceId ? <><LocalizedUiText id="ui.once-connected-run"/> <code>list_folder</code><LocalizedUiText id="ui.without-arguments-a-list-of-team"/></> : <>{label('연결 후 다음 도구로 허용한 프로젝트를 확인하세요.','After connecting, check your approved projects with')} <code>list_gitlab_projects</code></>}</p>
          </li>
        </ol>
      </details>
      <section
        className="mcp-card mcp-current"
        aria-labelledby="current-connections"
      >
        <h2 id="current-connections"><LocalizedUiText id="ui.my-connections"/> <span>{connections.length}<LocalizedUiText id="ui.items-2" englishLeadingSpace/></span>
        </h2>
        <p><LocalizedUiText id="ui.disconnect-apps-you-no-longer-use"/></p>
        {connections.length === 0 ? (
          <p><LocalizedUiText id="ui.no-connections-issued"/></p>
        ) : (
          connections.map((c) => (
            <div className="mcp-row" key={c.id}>
              <div>
                <strong>{c.name}</strong>
                <small>
                  {c.oauth ? localizedUi("ui.browser-sign-in") : localizedUi("ui.manual-token")}{c.personal && ' · '+label('개인 연결','Personal connection')}{c.originals && localizedUi("ui.original-download-permitted")} ·{' '}
                  {new Date(c.expires_at).toLocaleDateString(language)}{' '}
                  {c.oauth ? localizedUi("ui.expires-if-unused") : localizedUi("ui.expired")}
                </small>
              </div>
              <button
                disabled={busy}
                aria-label={c.name + localizedUi("ui.disconnect-2")}
                onClick={() =>
                  void action(async () => {
                    await api('mcp-tokens/' + c.id, { method: 'DELETE' });
                    if (c.id === secretId) setSecret('');
                    await refresh();
                    setMessage('연결이 해제됐습니다.');
                  })
                }
              ><LocalizedUiText id="ui.disconnect"/></button>
            </div>
          ))
        )}
      </section>
    </section>
  );
}
