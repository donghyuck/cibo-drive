import { ContentSkeleton } from './content-skeleton';
import { SettingSwitch } from './setting-switch';
import { useEffect, useState } from 'react';

import { api, post } from './drive-api';

type Connection = {
  id: string;
  provider: 'naver' | 'bizbee';
  address: string;
  mcpEnabled: boolean;
};
const names = { naver: '네이버 메일', bizbee: 'Bizbee 메일' };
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
}: {
  tab: 'browse' | 'connected';
  onConnected: () => void;
}) {
  const [catalog, setCatalog] = useState<{ configured: boolean; connections: Connection[] }>();
  const [provider, setProvider] = useState<Connection['provider']>();
  const [confirmDisconnect, setConfirmDisconnect] = useState<string>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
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
    setNotice('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="personal-mail">
      <header>
        <h2>{tab === 'browse' ? '개인 메일' : '연결된 메일'}</h2>
      </header>
      <p role="status" className="mail-status">
        {busy ? '메일 요청을 처리하는 중…' : notice}
      </p>
      {error && <p role="alert">{error}</p>}
      {!catalog && !error && <ContentSkeleton layout="plugins" label="메일 연결을 불러오는 중…"/>}
      {tab === 'browse' &&
        catalog &&
        (Object.keys(names) as Array<keyof typeof names>).map((id) => (
          <article className="plugin-card" key={id}>
            <MailProviderLogo provider={id} />
            <div>
              <strong>{names[id]}</strong>
              <p>계정을 연결하고 MCP에서 받은 메일을 읽을 수 있도록 설정합니다.</p>
            </div>
            {catalog.configured ? (
              <button type="button" disabled={busy} onClick={() => setProvider(id)}>
                {names[id]} 연결
              </button>
            ) : (
              <span>서버 암호화 키 설정 필요</span>
            )}
          </article>
        ))}
      {tab === 'browse' && provider && (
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
              setNotice(names[connection.provider] + '에 연결했습니다.');
              onConnected();
            });
          }}
        >
          <h3>{names[provider]} 연결</h3>
          {provider === 'naver' && (
            <p>네이버 메일에서 IMAP을 켜고 애플리케이션 비밀번호를 발급하세요.</p>
          )}
          <label>
            메일 주소
            <input name="address" type="email" autoComplete="username" required maxLength={254} />
          </label>
          <label>
            {provider === 'naver' ? '애플리케이션 비밀번호' : 'IMAP 비밀번호'}
            <input name="password" type="password" autoComplete="off" required maxLength={256} />
          </label>
          <button disabled={busy}>연결 확인 및 저장</button>
          <button type="button" disabled={busy} onClick={() => setProvider(undefined)}>
            취소
          </button>
        </form>
      )}
      {tab === 'connected' && catalog && !catalog.connections.length && (
        <p>연결된 메일이 없습니다.</p>
      )}
      {tab === 'connected' &&
        catalog?.connections.map((connection) => (
          <article className="plugin-card" key={connection.id}>
            <MailProviderLogo provider={connection.provider} />
            <div>
              <strong>{names[connection.provider]}</strong>
              <p>{connection.address}</p>
            </div>
            <SettingSwitch className="plugin-agent" label="내 Cibo Drive MCP 앱에서 메일 열람 허용"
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
                      setNotice(
                        enabled
                          ? '이 연결의 MCP 메일 접근을 허용했습니다.'
                          : '이 연결의 MCP 메일 접근을 차단했습니다.',
                      );
                    });
                  }}
            />
            <div className="plugin-actions">
              {confirmDisconnect === connection.id ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api(base + '/' + connection.id, { method: 'DELETE' });
                        setCatalog(
                          (current) =>
                            current && {
                              ...current,
                              connections: current.connections.filter(
                                (c) => c.id !== connection.id,
                              ),
                            },
                        );
                        setConfirmDisconnect(undefined);
                        setNotice('메일 연결을 해제했습니다.');
                      })
                    }
                  >
                    해제 확인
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
                  onClick={() => setConfirmDisconnect(connection.id)}
                >
                  연결 해제
                </button>
              )}
            </div>
          </article>
        ))}
    </section>
  );
}
