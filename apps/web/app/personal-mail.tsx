import { useEffect, useState } from 'react';
import { Mail } from 'lucide-react';
import { api, post } from './drive-api';

type Connection = {
  id: string;
  provider: 'naver' | 'bizbee';
  address: string;
  mcpEnabled: boolean;
};
type Header = { uid: number; messageRef?:string; subject: string; from: string[]; date: string | null };
type Results = {
  connectionId: string;
  folder: string;
  uidValidity: string;
  totalMatches: number;
  messages: Header[];
};
type Message = Header & { text: string; truncated: boolean; attachments: string[] };
const names = { naver: '네이버 메일', bizbee: 'Bizbee 메일' };
const base = 'personal-mail';

export function PersonalMail({
  tab,
  onConnected,
}: {
  tab: 'browse' | 'connected';
  onConnected: () => void;
}) {
  const [catalog, setCatalog] = useState<{ configured: boolean; connections: Connection[] }>();
  const [provider, setProvider] = useState<Connection['provider']>();
  const [opened, setOpened] = useState<{ connection: Connection; folders: string[] }>();
  const [folder, setFolder] = useState('INBOX');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Results>();
  const [message, setMessage] = useState<Message>();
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
  function clearResults() {
    setResults(undefined);
    setMessage(undefined);
  }
  async function open(connection: Connection) {
    clearResults();
    setOpened(undefined);
    const data: { folders: string[] } = await post(base + '/folders', {
      connectionId: connection.id,
    });
    setFolder(data.folders.includes('INBOX') ? 'INBOX' : (data.folders[0] ?? ''));
    setQuery('');
    setOpened({ connection, folders: data.folders });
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
      {!catalog && !error && <p role="status">메일 연결을 불러오는 중…</p>}
      {tab === 'browse' &&
        catalog &&
        (Object.keys(names) as Array<keyof typeof names>).map((id) => (
          <article className="plugin-card" key={id}>
            <Mail aria-hidden="true" />
            <div>
              <strong>{names[id]}</strong>
              <p>개인 메일의 제목과 본문을 읽기 전용으로 검색합니다.</p>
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
            <Mail aria-hidden="true" />
            <div>
              <strong>{names[connection.provider]}</strong>
              <p>{connection.address}</p>
              <label>
                <input
                  type="checkbox"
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
                />{' '}
                내 Cibo Drive MCP 앱에서 메일 열람 허용
              </label>
            </div>
            <div className="plugin-actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => open(connection))}
              >
                메일 검색
              </button>
              {confirmDisconnect === connection.id ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api(base + '/' + connection.id, { method: 'DELETE' });
                        if (opened?.connection.id === connection.id) {
                          setOpened(undefined);
                          clearResults();
                        }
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
      {tab === 'connected' && opened && (
        <section className="mail-workspace" aria-label="메일 검색 결과">
          <h3>
            {names[opened.connection.provider]} · {opened.connection.address}
          </h3>
          <form
            className="personal-mail-form"
            onSubmit={(e) => {
              e.preventDefault();
              clearResults();
              void run(async () =>
                setResults(
                  await post(base + '/search', {
                    connectionId: opened.connection.id,
                    folder,
                    query,
                  }),
                ),
              );
            }}
          >
            <label>
              메일함
              <select
                value={folder}
                disabled={busy}
                onChange={(e) => {
                  setFolder(e.target.value);
                  clearResults();
                }}
              >
                {opened.folders.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
            <label>
              메일 검색어
              <input
                type="search"
                value={query}
                maxLength={500}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <button disabled={busy || !folder}>검색</button>
          </form>
          <div className="mail-results" data-preview={!!message}>
            {results && (
              <div>
                <p role="status">
                  검색 결과 {results.totalMatches}건 중 {results.messages.length}건
                </p>
                {!results.messages.length && <p>조건에 맞는 메일이 없습니다.</p>}
                <ul className="personal-list">
                  {results.messages.map((header) => (
                    <li key={header.uid}>
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={message?.uid === header.uid}
                        onClick={() =>
                          void run(async () => {
                            setMessage(undefined);
                            setMessage(
                              await post(base + '/read', {
                                connectionId: results.connectionId,
                                folder: results.folder,
                                uidValidity: results.uidValidity,
                                messageRef: header.messageRef,
                                uid: header.uid,
                              }),
                            );
                          })
                        }
                      >
                        {header.subject || '제목 없음'}
                      </button>
                      <small>
                        {header.from.join(', ')}{' '}
                        {header.date && new Date(header.date).toLocaleDateString()}
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {message && (
              <article className="mail-message" aria-label="메일 본문">
                <button type="button" onClick={() => setMessage(undefined)}>
                  본문 닫기
                </button>
                <h3>{message.subject || '제목 없음'}</h3>
                <p>
                  {message.from.join(', ')}{' '}
                  {message.date && new Date(message.date).toLocaleString()}
                </p>
                <pre>{message.text || '표시할 본문이 없습니다.'}</pre>
                {message.truncated && <p>본문의 처음 30,000자만 표시합니다.</p>}
                {!!message.attachments.length && <p>첨부 파일 {message.attachments.join(', ')}</p>}
              </article>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
