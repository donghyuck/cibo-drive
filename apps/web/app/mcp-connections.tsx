import {Accordion, Dropdown} from './ui-controls';
import {UiText as LocalizedUiText, useDriveLocale as useUiLocale} from './drive-language';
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
  personal?: boolean;
};
export function McpConnections({ canIssue, spaceId }: { canIssue: boolean; spaceId: number | null }) {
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
      <h1><LocalizedUiText id="ui.ai-agent-connections"/></h1>
      <p><LocalizedUiText id="ui.search-your-workspace-and-read-document"/></p>
      <section className="mcp-card connection-instructions" aria-labelledby="chatgpt-first-connection">
        <h2 id="chatgpt-first-connection"><LocalizedUiText id="ui.install-and-connect-the-chatgpt-plugin"/></h2>
        <p><LocalizedUiText id="ui.add-the-cibo-drive-installation-file"/></p>
        <div className="connection-actions">
          <a className="chatgpt-connect primary" href={`/downloads/cibo-drive-${chatgptPlugin.packageVersion}.zip`} download><Download size={16} aria-hidden="true"/><LocalizedUiText id="ui.download-plugin-zip"/> {chatgptPlugin.packageVersion}</a>
          <a className="chatgpt-connect connection-secondary" href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer"><ExternalLink size={16} aria-hidden="true"/><LocalizedUiText id="ui.open-chatgpt-plugins"/></a>
        </div>
        <ol>
          <li><LocalizedUiText id="ui.select-2"/> <strong><LocalizedUiText id="ui.download-plugin-zip-2"/></strong><LocalizedUiText id="ui.above-to-save-the-installation-file"/></li>
          <li><LocalizedUiText id="ui.in-chatgpt-s-sidebar-choose"/> <strong><LocalizedUiText id="ui.plugins-add-upload-plugin-archive"/></strong><LocalizedUiText id="ui.text-4"/></li>
          <li><LocalizedUiText id="ui.select-the-downloaded-zip-and-click"/> <strong><LocalizedUiText id="ui.add-plugin"/></strong><LocalizedUiText id="ui.text-5"/></li>
          <li><LocalizedUiText id="ui.open-the-app-connection-in-your"/></li>
          <li><strong><LocalizedUiText id="ui.try-in-chat"/></strong>{spaceId?<LocalizedUiText id="ui.or-select-cibo-drive-in-the"/>:label(' 를 선택한 다음 “연결된 GitLab 프로젝트를 보여줘”라고 질문해 보세요.',' and ask “Show my connected GitLab projects.”')}</li>
        </ol>
        {!spaceId&&<p role="note">{label('개인 GitLab 프로젝트를 조회할 수 있습니다. 팀 문서 접근은 관리자 승인이 필요합니다.','You can read personal GitLab projects. Team document access requires administrator approval.')}</p>}
        <p><LocalizedUiText id="ui.if-you-have-already-added-the"/></p>
        <a className="chatgpt-connect connection-secondary" href={`https://chatgpt.com/plugins/plugin_${chatgptPlugin.appId}`} target="_blank" rel="noopener noreferrer">
          <Plug2 size={16} aria-hidden="true" /> <LocalizedUiText id="ui.connect-in-chatgpt"/></a>
      </section>
      {spaceId && <Accordion className="mcp-help" title={<LocalizedUiText id="ui.approve-folder-creation-and-file-uploads"/>}>
        <p><LocalizedUiText id="ui.editors-and-administrators-can-request"/> <code>documents:read documents:write</code><LocalizedUiText id="ui.in-a-separate-oauth-connection-and"/></p>
        <p><LocalizedUiText id="ui.allow-original-downloads-when-approving-the"/></p>
      </Accordion>}
      <details className="mcp-card mcp-help connection-instructions">
        <summary><LocalizedUiText id="ui.other-ai-apps-or-direct-mcp"/></summary>
        <p><LocalizedUiText id="ui.use-these-values-for-chatgpt-add"/></p>
        <label className="connection-client"><LocalizedUiText id="ui.app-to-connect"/><Dropdown value={client} onChange={event=>setClient(event.target.value)}>
            <option value="cibo-chatgpt"><LocalizedUiText id="ui.chatgpt-direct-mcp-setup"/></option>
            {spaceId && <option value="cibo-knowledge"><LocalizedUiText id="ui.cibo-knowledge-read-only"/></option>}
            <option value="cibo-claude">Claude</option>
            <option value="cibo-gemini">Gemini CLI</option>
            <option value="cibo-codex">Codex</option>
          </Dropdown>
        </label>
        <dl className="connection-field-list">
          {[
            [localizedUi("ui.server-address"),selectedEndpoint,localizedUi("ui.mcp-server-url-or-endpoint")],
            [localizedUi("ui.connection-type"),'Streamable HTTP',localizedUi("ui.remote-http-connection")],
            [localizedUi("ui.authentication-method"),'OAuth',localizedUi("ui.browser-sign-in-and-permission-approval")],
            [localizedUi("ui.client-id"),client,localizedUi("ui.public-app-id-no-separate-issue")],
            [localizedUi("ui.scope"),'documents:read',spaceId ? localizedUi("ui.read-only-scope-for-team-documents") : label('개인 GitLab 프로젝트 읽기 권한','Read personal GitLab projects')],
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
                  {c.oauth ? localizedUi("ui.browser-sign-in") : localizedUi("ui.manual-token")}{c.personal && ' · '+label('개인 GitLab','Personal GitLab')}{c.originals && localizedUi("ui.original-download-permitted")} ·{' '}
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
