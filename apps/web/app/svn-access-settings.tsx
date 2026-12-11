import { useEffect, useState, type FormEvent } from 'react';
import { api } from './drive-api';
import { useDriveLocale } from './drive-language';
import { ContentSkeleton } from './content-skeleton';

type Policy = { allowedPaths: string[]; revision: number; keyConfigured: boolean };
const endpoint = 'admin/svn-access';

export function SvnAccessSettings() {
  const { label } = useDriveLocale();
  const [policy, setPolicy] = useState<Policy>();
  const [draft, setDraft] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function apply(updated: Policy) {
    setPolicy(updated);
    setDraft(updated.allowedPaths.join('\n'));
  }

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api(endpoint, { signal: controller.signal }).then(apply).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    const allowedPaths = draft.split('\n').map((value) => value.trim()).filter(Boolean);
    try {
      const updated: Policy = await api(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowedPaths, revision: policy.revision }),
      });
      apply(updated);
      setMessage(!updated.allowedPaths.length
        ? label('허용 경로를 비웠습니다. SVN 조회가 차단됩니다.', 'Allowed paths cleared. SVN reads are disabled.')
        : updated.keyConfigured
          ? label('저장했습니다. 플러그인에서 연결 테스트를 할 수 있습니다.', 'Saved. Users can test connections in Plugins.')
          : label('허용 경로를 저장했습니다.', 'Allowed paths saved.'));
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="admin">
    <p>{label(
      '사내 SVN의 HTTPS 저장소 경로를 줄마다 하나씩 입력하세요. 등록한 경로와 하위 경로에서 연결 테스트와 변경 이력 조회를 할 수 있습니다.',
      'Enter one internal SVN repository HTTPS path per line. Users can test connections and read history for these paths and their descendants.',
    )}</p>
    <p>{label(
      '사용자는 플러그인에서 사용할 SVN 주소, 계정, 비밀번호를 입력합니다.',
      'Users enter their SVN address, username, and password in Plugins.',
    )}</p>
    {!policy && !error && <ContentSkeleton layout="settings" label={label('SVN 허용 경로를 불러오는 중…', 'Loading allowed SVN paths…')} />}
    {policy?.keyConfigured === false && <p role="status">{label(
      'SVN 연결을 사용하려면 서버 암호화 키가 필요합니다.',
      'A server encryption key is required for SVN connections.',
    )}</p>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {policy && <form className="personal-mail-form svn-policy-form" onSubmit={save}>
      <label>{label('허용된 SVN 경로', 'Allowed SVN paths')}
        <textarea value={draft} onChange={(event) => { setDraft(event.target.value); setMessage(''); }}
          placeholder="https://svn.example.com/svn/project" rows={6} maxLength={8200} disabled={busy}
          autoCapitalize="none" spellCheck={false} />
      </label>
      <button type="submit" disabled={busy || (policy.revision > 0 && draft === policy.allowedPaths.join('\n'))}>{label('저장', 'Save')}</button>
      <button type="button" disabled={busy} onClick={() => { setMessage(''); setReload((n) => n + 1); }}>{label('다시 불러오기', 'Reload')}</button>
    </form>}
    {!policy && error && <button type="button" onClick={() => setReload((n) => n + 1)}>{label('다시 불러오기', 'Reload')}</button>}
  </section>;
}
