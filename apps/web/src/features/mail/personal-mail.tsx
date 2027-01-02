import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale } from '../../shared/i18n/drive-language';
import {MailDialog} from './mail-approval';
import { OperationNoticeContext } from '../workspace/operation-toast';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import { useContext, useEffect, useState } from 'react';

import { api, post } from '../../shared/api/drive-api';
import { PluginBrowseActions, PluginConnectDialog, PluginConnectionProgress, PluginConnectionRow, PluginDirectoryEmpty } from '../workspace/plugin-directory';

type Connection = {
  id: string;
  provider: 'naver' | 'bizbee';
  address: string;
  mcpEnabled: boolean;
  attachmentEnabled:boolean;
  sendEnabled:boolean;
  chatSendEnabled:boolean;
  chatSendTokenId:string|null;
  driveAttachmentEnabled:boolean;
};
const base = 'personal-mail';

function MailProviderLogo({ provider }: { provider: Connection['provider'] }) {
  return (
    <span className="mail-provider-logo" aria-hidden="true">
      <img alt="" src={'/providers/' + provider + '-mail.png'} width={24} height={24} />
    </span>
  );
}

export function PersonalMail({
  tab, initialProvider,
  onConnected,
  onBrowse,
  providers,
  onManage,
  settingsId,
  onSettingsBack,
}: {
  initialProvider?:Connection['provider'];
  tab: 'browse' | 'connected';
  onConnected: (provider:Connection['provider'],id:string) => void;
  onBrowse: () => void;
  providers: readonly Connection['provider'][];
  onManage: (provider: Connection['provider'], id?: string) => void;
  settingsId?: string;
  onSettingsBack: () => void;
}) {
  const {t:localizedUi,label}=useUiLocale();
  const names = {naver:label('네이버 메일','NAVER Mail'),bizbee:label('비즈비 메일','Bizbee Mail')};
  const descriptions = {
    naver:label('네이버 메일에서 요청과 첨부파일을 찾아봅니다.', 'Find requests and attachments in NAVER Mail.'),
    bizbee:label('회사 메일에서 업무 요청과 회신을 확인합니다.', 'Review requests and replies in your company mailbox.'),
  };

  const [catalog, setCatalog] = useState<{ configured: boolean; connections: Connection[] }>();
  const [provider, setProvider] = useState<Connection['provider']>();
  const [compose,showCompose]=useState(false);
  const [sending,setSending]=useState<Record<string,boolean>>({});
  const [confirmDisconnect, setConfirmDisconnect] = useState<string>();
  const notify = useContext(OperationNoticeContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api(base+'/sending',{signal:controller.signal}).then(setSending).catch(()=>{});
    api(base, { signal: controller.signal })
      .then(data=>{
        if(controller.signal.aborted)return;
        setCatalog(data);
        if(initialProvider && data.configured && !data.connections.some((c:Connection)=>c.provider===initialProvider))
          chooseProvider(initialProvider);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, []);

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function removeConnection(id: string) {
    await api(base + '/' + id, { method: 'DELETE' });
    setCatalog((current) => current && {
      ...current, connections: current.connections.filter((item) => item.id !== id),
    });
    setConfirmDisconnect(undefined);
    if (settingsId === id) onSettingsBack();
  }
  function closeForm() {
    setProvider(undefined);
    setError('');
  }
  function chooseProvider(id: Connection['provider']) {
    setError('');
    setProvider(id);
  }
  return (
    <section className="personal-mail plugin-directory-group plugin-directory-mail" aria-label={localizedUi("ui.mail")}>
      {!settingsId && <header>
        <h2>{tab === 'browse' ? localizedUi("ui.mail") : localizedUi("ui.connected-mail")}</h2>
      </header>}
      <p role="status" className="mail-status">
        {busy && !provider ? localizedUi("ui.processing-mail-request") : ''}
      </p>
      {error && !provider && <p role="alert"><UiMessage text={error}/></p>}
      {!catalog && !error && <ContentSkeleton layout="plugins" label={localizedUi("ui.loading-mail-connections")}/>}
      {tab === 'browse' &&
        catalog &&
        providers.map((id) => (
          <article className="plugin-card" key={id}>
            <MailProviderLogo provider={id} />
            <div>
              <strong>{names[id]}</strong>
              <p>{descriptions[id]}</p>
            </div>
            <div className="plugin-actions">
              {catalog.connections.some((item) => item.provider === id) || catalog.configured
                ? <PluginBrowseActions name={names[id]} disabled={busy} connectAnother
                    onManage={catalog.connections.some((item) => item.provider === id) ? () => {
                      const connections = catalog.connections.filter((item) => item.provider === id);
                      onManage(id, connections.length === 1 ? connections[0]?.id : undefined);
                    } : undefined}
                    onConnect={catalog.configured ? () => chooseProvider(id) : undefined}
                    removals={catalog.connections.filter((item) => item.provider === id).map((item) => ({
                      id: item.id, name: item.address, remove: () => removeConnection(item.id),
                    }))} />
                : <span><LocalizedUiText id="ui.server-encryption-key-configuration-required"/></span>}
            </div>
          </article>
        ))}
      {tab === 'browse' && provider && providers.includes(provider) && (
        <PluginConnectDialog title={names[provider]} icon={<MailProviderLogo provider={provider} />} busy={busy}
          onClose={closeForm}>
        <form
          className="personal-mail-form"
          key={provider}
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const data = new FormData(form);
            void run(async () => {
              const connection: Connection = await post(base, {
                provider,
                address: data.get('address'),
                password: data.get('password'),
              });
              form.reset();
              setCatalog(
                (current) =>
                  current && { ...current, connections: [...current.connections, connection] },
              );
              setProvider(undefined);
              notify({ message: label(names[connection.provider]+'에 연결했습니다.', 'Connected to '+names[connection.provider]+'.') });
              onConnected(connection.provider,connection.id);
            });
          }}
        >
          {error && <p role="alert"><UiMessage text={error}/></p>}
          {initialProvider && <p>{label('계정 확인 후 메일 읽기와 발송 권한을 따로 선택합니다. 비밀번호는 ChatGPT에 전달되지 않습니다.','Choose read and send permissions separately after signing in. Your password stays out of ChatGPT.')}</p>}
          {provider === 'naver' && (
            <div className="connection-howto"><ol><li><LocalizedUiText id="ui.enable-imap-smtp-in-naver-mail"/></li><li><LocalizedUiText id="ui.enable-two-step-verification-under-naver"/></li><li><LocalizedUiText id="ui.enter-your-email-address-and-generated"/></li></ol><p><a href="https://mail.naver.com/" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.open-naver-mail"/></a> · <a href="https://help.naver.com/service/30029/contents/21344" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.imap-setup-guide"/></a> · <a href="https://help.naver.com/service/5640/contents/8584" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.issue-an-app-password"/></a></p></div>
          )}
          {provider==='bizbee'&&<p className="connection-howto"><LocalizedUiText id="ui.enter-your-company-s-bizbee-email"/> <a href="https://works.bizbee.co.kr/" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.open-bizbee"/></a> · <a href="https://help.bizbee.co.kr/" target="_blank" rel="noopener noreferrer"><LocalizedUiText id="ui.bizbee-help"/></a></p>}
          <label><LocalizedUiText id="ui.email-address"/><input name="address" type="email" autoComplete="username" required
              placeholder={provider === 'naver' ? 'example@naver.com' : 'name@example.com'} maxLength={254} />
          </label>
          <label>
            {provider === 'naver' ? localizedUi("ui.app-password") : localizedUi("ui.imap-password")}
            <input name="password" type="password" autoComplete="off" required maxLength={256} />
          </label>
          <button className="plugin-connect-primary" disabled={busy}>
            {busy ? <PluginConnectionProgress><LocalizedUiText id="ui.checking-mail-connection"/></PluginConnectionProgress> : localizedUi("ui.save-connection")}
          </button>
          <button type="button" disabled={busy} onClick={closeForm}><LocalizedUiText id="ui.cancel"/></button>
        </form>
        </PluginConnectDialog>
      )}
      {tab === 'connected' && catalog && !catalog.connections.some((item) => providers.includes(item.provider)) && (
        <PluginDirectoryEmpty
          message={providers.length === 1 && providers[0] ? localizedUi("ui.no-0-account-connected", names[providers[0]]) : localizedUi("ui.no-mail-accounts-connected")}
          action={localizedUi("ui.browse-mail-plugins")} onAction={onBrowse} />
      )}
      {tab === 'connected' &&
        catalog?.connections.filter((item) => providers.includes(item.provider) &&
          (!settingsId || item.id === settingsId)).map((connection) => {
          if (!settingsId) return <PluginConnectionRow key={connection.id}
            icon={<MailProviderLogo provider={connection.provider} />} name={names[connection.provider]} detail={connection.address}
            status={connection.mcpEnabled ? 'MCP 열람 허용' : 'MCP 열람 차단'}
            onSettings={() => onManage(connection.provider, connection.id)}/>;
          const permission = (<SettingSwitch className="plugin-agent" label={localizedUi("ui.allow-mail-reading-in-my-cibo")}
              description={localizedUi("ui.search-and-read-this-account-s")}
              checked={connection.mcpEnabled}
              disabled={busy}
              onChange={(e) => {
                const enabled = e.target.checked;
                void run(async () => {
                  const updated: Connection = await api(base + '/' + connection.id, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled }),
                  });
                  setCatalog(
                    (current) =>
                      current && {
                        ...current,
                        connections: current.connections.map((c) =>
                          c.id === updated.id ? updated : c,
                        ),
                      },
                  );
                  notify({ message: enabled
                    ? '이 연결의 MCP 메일 접근을 허용했습니다.'
                    : '이 연결의 MCP 메일 접근을 차단했습니다.' });
                });
              }}
            />);
          return (
          <article className="plugin-card plugin-settings-card" key={connection.id}>
            <MailProviderLogo provider={connection.provider} />
            <div>
              <h2>{names[connection.provider]}</h2>
              <p>{connection.address}</p>
            </div>
            <div className="plugin-actions">
              {confirmDisconnect === connection.id ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    data-remove
                    onClick={() =>
                      void run(async () => {
                        await removeConnection(connection.id);
                        notify({ message: '메일 연결을 삭제했습니다.' });
                      })
                    }
                  ><LocalizedUiText id="ui.confirm-deletion"/></button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(undefined)}
                  ><LocalizedUiText id="ui.cancel"/></button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  data-remove
                  onClick={() => setConfirmDisconnect(connection.id)}
                ><LocalizedUiText id="ui.delete"/></button>
              )}
            </div>
            <section className="plugin-settings-section"><h3><LocalizedUiText id="ui.permissions"/></h3>{permission}
              <SettingSwitch className="plugin-agent" label={localizedUi("ui.allow-reading-attachments")}
                description={localizedUi("ui.connected-mcp-apps-can-read-requested")}
                checked={connection.attachmentEnabled} disabled={busy||!connection.mcpEnabled}
                onChange={e=>{
                  const enabled=e.target.checked;
                  void run(async()=>{
                    const updated:Connection=await api(base+'/'+connection.id+'/attachments',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
                    setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                    notify({message:enabled?'첨부파일 읽기를 허용했습니다.':'첨부파일 읽기를 차단했습니다.'});
                  });
                }}/>
              <SettingSwitch className="plugin-agent" label={localizedUi("ui.allow-sending-mail-after-approval")}
                description={!sending[connection.provider]?localizedUi("ui.outgoing-server-configuration-required"):localizedUi("ui.create-drafts-in-this-account-and")}
                checked={connection.sendEnabled} disabled={busy||(!connection.sendEnabled&&(!connection.mcpEnabled||!sending[connection.provider]))}
                onChange={e=>{
                  const enabled=e.target.checked;
                  void run(async()=>{
                    const updated:Connection=await api(base+'/'+connection.id+'/send',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
                    setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                    notify({message:enabled?'승인 후 발송을 허용했습니다.':'메일 발송을 차단했습니다.'});
                  });
                }}/>
              <ChatApprovalSwitch connection={connection} busy={busy}
                canSend={!!sending[connection.provider] && connection.mcpEnabled && connection.sendEnabled}
                save={tokenId=>void run(async()=>{
                  const updated:Connection=await api(base+'/'+connection.id+'/chat-send',{
                    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({tokenId})
                  });
                  setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                  notify({message:tokenId
                    ?label('새 초안부터 선택한 채팅에서 승인하면 발송됩니다.','New drafts can be sent after approval in the selected chat.')
                    :label('웹에서 승인하도록 변경했습니다.','Switched to web approval.')});
                })}/>
              <SettingSwitch className="plugin-agent" label={localizedUi("ui.allow-ai-agent-to-request-team")}
                description={localizedUi("ui.ai-can-designate-team-files-for")}
                checked={connection.driveAttachmentEnabled}
                disabled={busy||!connection.sendEnabled}
                onChange={e=>{
                  const enabled=e.target.checked;
                  void run(async()=>{
                    const updated:Connection=await api(base+'/'+connection.id+'/drive-attachments',{
                      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})
                    });
                    setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                    notify({message:enabled?'팀 파일 첨부 요청을 허용했습니다.':'팀 파일 첨부 요청을 차단했습니다. 기존 첨부 요청도 만료됩니다.'});
                  });
                }}/>
              {connection.sendEnabled&&sending[connection.provider]&&<button type="button" className="mail-compose-action" onClick={()=>showCompose(true)}><LocalizedUiText id="ui.compose-new-mail"/></button>}
              {compose&&connection.sendEnabled&&<MailDialog connection={connection} close={()=>showCompose(false)}/>}
            </section>
          </article>
          );
        })}
    </section>
  );
}


type ChatLink = {id:string; name:string; issued_at:string; companyOnly?:boolean};

function ChatApprovalSwitch({connection,canSend,busy,save}:{
  connection:Connection;canSend:boolean;busy:boolean;save:(id:string|null)=>void;
}) {
  const {t,label,language}=useUiLocale();
  const [links,setLinks]=useState<ChatLink[]>();
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  const [choice,choose]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    setLinks(undefined);
    api(base+'/chat-send-connections',{signal:controller.signal})
      .then((rows:ChatLink[])=>{
        if(!controller.signal.aborted)
          setLinks(rows.filter(row=>connection.provider==='bizbee'||!row.companyOnly));
      })
      .catch(()=>{if(!controller.signal.aborted)setFailed(true)});
    return ()=>controller.abort();
  },[attempt,connection.provider]);
  const enabled=!!connection.chatSendTokenId;
  const selected=links?.find(link=>link.id===connection.chatSendTokenId);
  const candidate=links?.length===1 ? links[0] : links?.find(link=>link.id===choice);
  const name=(link:ChatLink)=>link.name+' · '+new Date(link.issued_at).toLocaleString(language);
  const displayed=selected??(!enabled&&canSend&&links?.length===1?links[0]:undefined);
  const hint=!canSend
    ?label('먼저 메일 열람과 승인 후 메일 발송을 켜세요.','Enable mail reading and sending after approval first.')
    :failed ?label('연결 목록을 불러오지 못했습니다.','Could not load connections.')
    :!links ?label('연결 확인 중…','Checking connections…')
    :enabled&&!selected ?label('이전 연결을 사용할 수 없습니다. 스위치를 끄고 다시 연결하세요.','The previous connection is unavailable. Turn this off and reconnect.')
    :!links.length ?label('먼저 AI Agent 연결에서 ChatGPT 또는 Codex를 연결하세요.','Connect ChatGPT or Codex in AI Agent connections first.')
    :!enabled&&!candidate ?label('아래에서 발송을 승인할 연결 하나를 선택한 뒤 켜세요.','Select one connection below before turning this on.')
    :enabled ?label('이 연결에서 수신자와 내용을 승인하면 웹에서 다시 묻지 않습니다. 다른 연결은 웹 승인이 필요합니다.','Confirm recipients and content in this chat to send without a second web prompt. Other connections still use web approval.')
    :label('켜면 새 초안부터 채팅에서 한 번 승인해 발송합니다. 끄면 웹에서 승인합니다.','Turn on to approve new drafts once in chat. Turn off to approve on the web.');
  return <>
    <SettingSwitch className="plugin-agent" label={t('ui.send-directly-after-chat-approval')}
      description={<>{hint}{displayed &&
        <span className="mail-chat-target">{name(displayed)}</span>}</>}
      checked={enabled} disabled={busy||(!enabled&&(!canSend||!candidate))}
      onChange={event=>{
        if(!event.target.checked){choose('');save(null)}
        else if(candidate)save(candidate.id);
      }}/>
    {canSend&&failed&&<button type="button" onClick={()=>retry(n=>n+1)}>{label('다시 확인','Retry')}</button>}
    {canSend&&!enabled&&links&&links.length>1&&<div className="mail-approval-mode">
      <label>{label('발송을 승인할 연결','Connection for approval')}
        <Dropdown value={candidate?.id??''} disabled={busy} onChange={e=>choose(e.target.value)}>
          <option value="">{label('연결 선택','Select a connection')}</option>
          {links.map(link=><option key={link.id} value={link.id}>{name(link)}</option>)}
        </Dropdown>
      </label>
    </div>}
  </>;
}
