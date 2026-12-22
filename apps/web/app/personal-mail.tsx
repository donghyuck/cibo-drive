import {MailDialog} from './mail-approval';
import { OperationNoticeContext } from './operation-toast';
import { ContentSkeleton } from './content-skeleton';
import { SettingSwitch } from './setting-switch';
import { useContext, useEffect, useState } from 'react';

import { api, post } from './drive-api';
import { PluginBrowseActions, PluginConnectDialog, PluginConnectionProgress, PluginConnectionRow, PluginDirectoryEmpty } from './plugin-directory';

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
const names = { naver: '네이버 메일', bizbee: 'Bizbee 메일' };
const descriptions = {
  naver: '스마트메일함과 자동 분류로 받은 메일을 정리합니다.',
  bizbee: '회사 계정으로 업무 메일을 주고받고 메일함을 관리합니다.',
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
  tab,
  onConnected,
  onBrowse,
  providers,
  onManage,
  settingsId,
  onSettingsBack,
}: {
  tab: 'browse' | 'connected';
  onConnected: () => void;
  onBrowse: () => void;
  providers: readonly Connection['provider'][];
  onManage: (provider: Connection['provider'], id?: string) => void;
  settingsId?: string;
  onSettingsBack: () => void;
}) {
  const [catalog, setCatalog] = useState<{ configured: boolean; connections: Connection[] }>();
  const [provider, setProvider] = useState<Connection['provider']>();
  const [compose,showCompose]=useState(false);
  const [sending,setSending]=useState<Record<string,boolean>>({});
  const [chatConnections,setChatConnections]=useState<{id:string;name:string;issued_at:string}[]>([]);
  const [confirmDisconnect, setConfirmDisconnect] = useState<string>();
  const notify = useContext(OperationNoticeContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api(base+'/sending',{signal:controller.signal}).then(setSending).catch(()=>{});
    api(base+'/chat-send-connections',{signal:controller.signal}).then(setChatConnections).catch(()=>{});
    api(base, { signal: controller.signal })
      .then(setCatalog)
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
    <section className="personal-mail plugin-directory-group plugin-directory-mail" aria-label="메일">
      {!settingsId && <header>
        <h2>{tab === 'browse' ? '메일' : '연결된 메일'}</h2>
      </header>}
      <p role="status" className="mail-status">
        {busy && !provider ? '메일 요청을 처리하는 중…' : ''}
      </p>
      {error && !provider && <p role="alert">{error}</p>}
      {!catalog && !error && <ContentSkeleton layout="plugins" label="메일 연결을 불러오는 중…"/>}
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
                : <span>서버 암호화 키 설정 필요</span>}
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
              notify({ message: names[connection.provider] + '에 연결했습니다.' });
              onConnected();
            });
          }}
        >
          {error && <p role="alert">{error}</p>}
          {provider === 'naver' && (
            <div className="connection-howto"><ol><li>네이버 메일의 환경설정 → POP3/IMAP 설정에서 IMAP/SMTP 사용을 켜세요.</li><li>네이버ID 보안 설정에서 2단계 인증을 설정하고 애플리케이션 비밀번호를 생성하세요.</li><li>메일 주소와 생성한 전용 비밀번호를 아래에 입력하세요.</li></ol><p><a href="https://mail.naver.com/" target="_blank" rel="noopener noreferrer">네이버 메일 열기 ↗</a> · <a href="https://help.naver.com/service/30029/contents/21344" target="_blank" rel="noopener noreferrer">IMAP 설정 방법</a> · <a href="https://help.naver.com/service/5640/contents/8584" target="_blank" rel="noopener noreferrer">애플리케이션 비밀번호 발급</a></p></div>
          )}
          {provider==='bizbee'&&<p className="connection-howto">회사에서 사용하는 Bizbee 메일 주소와 IMAP 인증 비밀번호를 입력하세요. IMAP 접속이 제한되거나 어떤 비밀번호를 사용해야 할지 모르면 회사 메일 관리자에게 확인하세요. 서버 주소는 Cibo Drive에서 설정합니다. <a href="https://works.bizbee.co.kr/" target="_blank" rel="noopener noreferrer">Bizbee 열기 ↗</a> · <a href="https://help.bizbee.co.kr/" target="_blank" rel="noopener noreferrer">Bizbee 도움말</a></p>}
          <label>
            메일 주소
            <input name="address" type="email" autoComplete="username" required
              placeholder={provider === 'naver' ? 'example@naver.com' : 'name@example.com'} maxLength={254} />
          </label>
          <label>
            {provider === 'naver' ? '애플리케이션 비밀번호' : 'IMAP 비밀번호'}
            <input name="password" type="password" autoComplete="off" required maxLength={256} />
          </label>
          <button className="plugin-connect-primary" disabled={busy}>
            {busy ? <PluginConnectionProgress>메일 연결을 확인하는 중…</PluginConnectionProgress> : '연결 저장'}
          </button>
          <button type="button" disabled={busy} onClick={closeForm}>
            취소
          </button>
        </form>
        </PluginConnectDialog>
      )}
      {tab === 'connected' && catalog && !catalog.connections.some((item) => providers.includes(item.provider)) && (
        <PluginDirectoryEmpty
          message={providers.length === 1 && providers[0] ? `${names[providers[0]]} 계정이 연결되어 있지 않습니다.` : '연결된 메일 계정이 없습니다.'}
          action="메일 플러그인 찾아보기" onAction={onBrowse} />
      )}
      {tab === 'connected' &&
        catalog?.connections.filter((item) => providers.includes(item.provider) &&
          (!settingsId || item.id === settingsId)).map((connection) => {
          if (!settingsId) return <PluginConnectionRow key={connection.id}
            icon={<MailProviderLogo provider={connection.provider} />} name={names[connection.provider]} detail={connection.address}
            status={connection.mcpEnabled ? 'MCP 열람 허용' : 'MCP 열람 차단'}
            onSettings={() => onManage(connection.provider, connection.id)}/>;
          const permission = (<SettingSwitch className="plugin-agent" label="내 Cibo Drive MCP 앱에서 메일 열람 허용"
              description="Cibo Drive 플러그인에서 이 계정의 메일을 검색하고 읽을 수 있습니다."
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
                  >
                    삭제 확인
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(undefined)}
                  >
                    취소
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  data-remove
                  onClick={() => setConfirmDisconnect(connection.id)}
                >
                  삭제
                </button>
              )}
            </div>
            <section className="plugin-settings-section"><h3>권한</h3>{permission}
              <SettingSwitch className="plugin-agent" label="첨부파일 읽기 허용"
                description="이 계정에 연결된 MCP 앱에서 필요한 첨부 문서와 이미지를 읽을 수 있습니다. 팀 드라이브에는 저장하지 않습니다."
                checked={connection.attachmentEnabled} disabled={busy||!connection.mcpEnabled}
                onChange={e=>{
                  const enabled=e.target.checked;
                  void run(async()=>{
                    const updated:Connection=await api(base+'/'+connection.id+'/attachments',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
                    setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                    notify({message:enabled?'첨부파일 읽기를 허용했습니다.':'첨부파일 읽기를 차단했습니다.'});
                  });
                }}/>
              <SettingSwitch className="plugin-agent" label="승인 후 메일 발송 허용"
                description={!sending[connection.provider]?'발신 서버 설정이 필요합니다.':'이 계정의 초안을 만들고 본인이 승인한 메일을 발송합니다.'}
                checked={connection.sendEnabled} disabled={busy||(!connection.sendEnabled&&(!connection.mcpEnabled||!sending[connection.provider]))}
                onChange={e=>{
                  const enabled=e.target.checked;
                  void run(async()=>{
                    const updated:Connection=await api(base+'/'+connection.id+'/send',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
                    setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                    notify({message:enabled?'승인 후 발송을 허용했습니다.':'메일 발송을 차단했습니다.'});
                  });
                }}/>
              <div className="plugin-agent">
                <label>채팅에서 승인 후 바로 발송
                  <select value={connection.chatSendTokenId??''}
                    disabled={busy||!connection.sendEnabled||!connection.mcpEnabled||!sending[connection.provider]}
                    onChange={e=>{
                      const tokenId=e.target.value||null;
                      void run(async()=>{
                        const updated:Connection=await api(base+'/'+connection.id+'/chat-send',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({tokenId})});
                        setCatalog(current=>current&&({...current,connections:current.connections.map(c=>c.id===updated.id?updated:c)}));
                        notify({message:tokenId?'선택한 연결에 메일 발송 권한을 위임했습니다.':'웹 승인 방식으로 변경했습니다.'});
                      });
                    }}>
                    <option value="">웹에서 승인</option>
                    {chatConnections.map(c=><option key={c.id} value={c.id}>{c.name} · {new Date(c.issued_at).toLocaleString('ko-KR')}</option>)}
                    {connection.chatSendTokenId&&!chatConnections.some(c=>c.id===connection.chatSendTokenId)&&<option value={connection.chatSendTokenId}>이전 연결</option>}
                  </select>
                </label>
                <p>선택한 OAuth 연결에 실제 메일 발송 권한을 위임합니다. Dot 또는 ChatGPT에서 발송 전 내용을 확인하고 승인하도록 설정하세요. Cibo Drive는 해당 앱의 승인 절차를 신뢰합니다.</p>
              </div>
              <SettingSwitch className="plugin-agent" label="AI Agent 팀 파일 첨부 요청 허용"
                description="AI는 이 계정의 메일 초안에 팀 파일을 지정할 수 있습니다. 원본은 본인이 발송을 승인한 후 서버에서 첨부하며, AI에 원본 읽기 권한을 부여하지 않습니다."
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
              {connection.sendEnabled&&sending[connection.provider]&&<button type="button" onClick={()=>showCompose(true)}>새 메일 작성</button>}
              {compose&&connection.sendEnabled&&<MailDialog connection={connection} close={()=>showCompose(false)}/>}
            </section>
          </article>
          );
        })}
    </section>
  );
}
