import {Dropdown} from '../../shared/ui/ui-controls';
import { UiMessage, useDriveLocale } from '../../shared/i18n/drive-language';
import { useEffect, useState } from 'react';
import { api, post } from '../../shared/api/drive-api';

const operations = ['create', 'update', 'delete'] as const;
type Rights = Record<(typeof operations)[number], boolean>;
type Policy = Rights & {
  mode: 'inherit' | 'work' | 'limit' | 'blocked';
  version: string | null;
  managerId: string | null;
  chatgptOriginals?: boolean;
};
type State = {
  admin: boolean;
  canManage: boolean;
  within: boolean;
  blocked: boolean;
  ceiling: Rights;
  policy: Policy;
  managers: { id: string; email: string }[];
};

export function AiFolderSettings({ id }: { id: string }) {
  const { label } = useDriveLocale();
  const [state, setState] = useState<State>();
  const [draft, setDraft] = useState<Policy>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = 'ai-folders/' + id;
  useEffect(() => {
    let current = true;
    api(path)
      .then((data) => {
        if (current) {
          setState(data);
          setDraft(data.policy);
        }
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [path]);
  const names = {
    create: label('생성', 'Create'),
    update: label('변경', 'Update'),
    delete: label('삭제', 'Delete'),
  };
  const blocked = state?.blocked || draft?.mode === 'blocked';
  const working = state?.within || draft?.mode === 'work';
  const editable = draft?.mode === 'limit' || draft?.mode === 'work';
  function change(next: Partial<Policy>) {
    if (!draft) return;
    setDraft({ ...draft, ...next });
    setMessage('');
    setError('');
  }
  async function save() {
    if (!draft || !state) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await post(path, {
        ...draft,
        chatgptOriginals:
          draft.mode === 'work' && draft.update && !!draft.chatgptOriginals,
      });
      const data = await api(path);
      setState(data);
      setDraft(data.policy);
      setMessage(label('권한을 저장했습니다.', 'Permissions saved.'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true') return null;
  return (
    <section className="svn-folder-details ai-folder">
      <details>
        <summary>{label('AI 작업 권한', 'AI permissions')}</summary>
        {state && draft ? (
          <fieldset disabled={busy}>
            {state.canManage && (
              <label>
                {label('폴더 정책', 'Folder policy')}
                <Dropdown
                  value={draft.mode}
                  onChange={(e) => {
                    const mode = e.target.value as Policy['mode'];
                    change({
                      mode,
                      managerId:
                        mode === 'work' ? state.policy.managerId : null,
                      ...(mode === state.policy.mode
                        ? state.policy
                        : mode === 'work'
                          ? { ...state.ceiling, delete: false }
                          : state.ceiling),
                    });
                  }}
                >
                  <option value="inherit">
                    {state.within
                      ? label('상위 권한 상속', 'Inherit permissions')
                      : label('일반 폴더', 'Regular folder')}
                  </option>
                  {state.admin && !state.within && !state.blocked && (
                    <option value="work">
                      {label('AI 작업 폴더', 'AI work folder')}
                    </option>
                  )}
                  {state.within && (
                    <option value="limit">
                      {label('하위 권한 제한', 'Restrict permissions')}
                    </option>
                  )}
                  <option value="blocked">
                    {label('AI 접근 차단', 'Block AI access')}
                  </option>
                </Dropdown>
              </label>
            )}
            <p>
              {blocked
                ? label(
                    '하위 항목까지 AI 검색과 접근을 차단합니다.',
                    'AI cannot search or access this folder or its contents.',
                  )
                : working
                  ? label(
                      '사용자와 연결에 허용된 범위에서만 작업합니다.',
                      'User and connection permissions still apply.',
                    )
                  : label(
                      'AI 검색과 조회만 가능합니다.',
                      'AI can search and read only.',
                    )}
            </p>
            {working && !blocked && (
              <div className="ai-rights">
                {operations.map((op) => (
                  <label key={op}>
                    <input
                      type="checkbox"
                      checked={state.ceiling[op] && (!editable || draft[op])}
                      disabled={
                        !state.canManage || !editable || !state.ceiling[op]
                      }
                      onChange={(e) => change({ [op]: e.target.checked })}
                    />
                    {names[op]}
                  </label>
                ))}
              </div>
            )}
            {state.admin && draft.mode === 'work' && (
              <>
                <label className="dot-read-setting">
                  <input
                    type="checkbox"
                    disabled={!draft.update}
                    checked={draft.update && !!draft.chatgptOriginals}
                    onChange={(e) =>
                      change({ chatgptOriginals: e.target.checked })
                    }
                  />
                  {label(
                    '내 ChatGPT·Dot 연결에 작업 폴더 원본 읽기 허용',
                    'Allow my ChatGPT and Dot connections to read work originals',
                  )}
                </label>
                <p>
                  {label(
                    '하위 폴더의 변경 권한을 따릅니다. 기존 파일을 수정하면 이전 버전은 팀 보관 정책에 따라 보존됩니다.',
                    'Subfolder edit restrictions apply. Previous versions follow team retention settings.',
                  )}
                </p>
              </>
            )}
            {state.admin && draft.mode === 'work' && (
              <label>
                {label('하위 폴더 관리 위임', 'Delegate subfolder management')}
                <Dropdown
                  value={draft.managerId ?? ''}
                  onChange={(e) =>
                    change({ managerId: e.target.value || null })
                  }
                >
                  <option value="">{label('위임 안 함', 'No delegate')}</option>
                  {state.managers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.email}
                    </option>
                  ))}
                </Dropdown>
              </label>
            )}
            {state.canManage && (
              <button
                type="button"
                disabled={
                  busy || JSON.stringify(state.policy) === JSON.stringify(draft)
                }
                onClick={save}
              >
                {label('권한 저장', 'Save permissions')}
              </button>
            )}
          </fieldset>
        ) : (
          !error && <p>{label('불러오는 중…', 'Loading…')}</p>
        )}
        {message && <p role="status"><UiMessage text={message}/></p>}
        {error && <p role="alert"><UiMessage text={error}/></p>}
      </details>
    </section>
  );
}
