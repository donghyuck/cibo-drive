import { UiMessage, useDriveLocale } from './drive-language';
import { useState } from 'react';
import type { Connection } from './personal-drives';
import { post } from './drive-api';
import { PluginConnectDialog } from './plugin-directory';
import { SettingSwitch } from './setting-switch';

export function MyboxIcon() {
  return (
    <svg
      role="img"
      aria-label="MYBOX"
      width="24"
      height="24"
      viewBox="0 0 24 24"
    >
      <rect width="24" height="24" rx="6" fill="#1769ee" />
      <path
        fill="white"
        d="M4 7l8-4 8 4-8 4zm0 2 7 3.5V21l-7-4zm16 0-7 3.5V21l7-4z"
      />
    </svg>
  );
}
export function MyboxConnect({
  close,
  connected,
  replace,
}: {
  replace?: Connection;
  close: () => void;
  connected: (entry: Connection) => void;
}) {
  const { label } = useDriveLocale();
  const [busy, wait] = useState(false),
    [error, fail] = useState('');
  return (
    <PluginConnectDialog
      title={
        replace
          ? label('MYBOX 토큰 교체', 'Replace MYBOX token')
          : label('네이버 MYBOX 연결', 'Connect NAVER MYBOX')
      }
      icon={<MyboxIcon />}
      busy={busy}
      onClose={close}
    >
      <form
        className="mybox-connect"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          const field = event.currentTarget.elements.namedItem(
            'token',
          ) as HTMLInputElement;
          wait(true);
          fail('');
          try {
            const result = await post('personal-drives/mybox', {
              token: field.value,
              replace: replace?.id,
              revision: replace?.revision,
            });
            field.value = '';
            connected(result);
          } catch (e) {
            fail((e as Error).message);
          } finally {
            wait(false);
          }
        }}
      >
        {replace && (
          <p role="alert">
            {label(
              '새 토큰을 검증하면 이 연결의 폴더 설정, 라벨 지정과 에이전트 권한이 초기화됩니다. MYBOX 원본은 유지됩니다.',
              'Reconnecting clears folder links, label assignments and agent permissions. Original files are kept.',
            )}
          </p>
        )}
        <p>
          <a href="https://mybox.naver.com/" target="_blank" rel="noreferrer">
            MYBOX ↗
          </a>{' '}
          {label(
            '설정 → 계정 및 개인 액세스 토큰 관리에서 전용 토큰을 만드세요.',
            'Create a dedicated token in Settings → Account and personal access tokens.',
          )}
        </p>
        <ol className="connection-howto">
          <li>{label('MYBOX의 토큰 생성 메뉴에서 이름을 Cibo Drive로 지정하고 유효기간을 선택하세요.','Create a token named Cibo Drive and choose an expiry date.')}</li>
          <li>{label('생성 직후 한 번 표시되는 토큰을 복사해 아래 입력란에 붙여 넣으세요.','Copy the token displayed once after creation and paste it below.')}</li>
          <li>{label('연결 후 사용할 폴더와 AI 읽기 권한을 지정하세요.','Select the folders and AI read permissions after connecting.')}</li>
        </ol>
        <p><a href="https://help.naver.com/service/5594/contents/25433" target="_blank" rel="noopener noreferrer">{label('MYBOX 공식 토큰 발급 안내','MYBOX token guide')}</a></p>
        <label>
          {label('개인 액세스 토큰', 'Personal access token')}
          <input
            className="plain-search-input"
            type="password"
            autoComplete="new-password"
            required
            name="token"
            maxLength={4096}
            disabled={busy}
          />
        </label>
        <small>
          {label(
            '토큰은 계정 전반에 접근할 수 있습니다. 시보에서는 연결할 폴더를 선택하고 에이전트 권한을 별도로 지정합니다. 공유받은 폴더와 암호 폴더는 지원하지 않습니다.',
            'The token can access your account. Select folders and grant agent access separately in Cibo. Received shares and password folders are unavailable.',
          )}
        </small>
        {error && <p role="alert"><UiMessage text={error}/></p>}
        <button
          className="plugin-connect-primary preview-primary"
          disabled={busy}
        >
          {busy
            ? label('연결 확인 중…', 'Checking…')
            : replace
              ? label('초기화 후 다시 연결', 'Reset and reconnect')
              : label('연결 후 폴더 선택', 'Connect and choose folders')}
        </button>
      </form>
    </PluginConnectDialog>
  );
}
export function MyboxPermissions({
  entry,
  changed,
}: {
  entry: Connection;
  changed: (entry: Connection) => void;
}) {
  const { label } = useDriveLocale();
  const [busy, wait] = useState(false),
    [error, fail] = useState('');
  async function change(
    root: string,
    read: boolean,
    create: boolean,
    readOriginal = false,
  ) {
    if (busy) return;
    wait(true);
    fail('');
    try {
      changed(
        await post('personal-drives/mybox/' + entry.id + '/access', {
          root,
          read,
          create,
          readOriginal,
          revision: entry.revision,
        }),
      );
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <section className="plugin-settings-section mybox-permissions">
      <h3>
        {label('현재 팀의 에이전트 권한', 'Agent permissions for this team')}
      </h3>
      <p>
        {label(
          '본인의 MCP 연결에만 적용됩니다. 상위 폴더를 허용하면 하위 항목도 포함됩니다.',
          'Applies to your MCP connections and includes nested items.',
        )}
      </p>
      {entry.roots.map((r) => {
        const grant = entry.grants?.find((g) => g.root === r.id);
        return (
          <fieldset key={r.id}>
            <legend>{r.name}</legend>
            <SettingSwitch
              label={label('에이전트 조회', 'Agent access')}
              description={label(
                '파일명 검색과 목록 조회를 허용합니다. 끄면 아래 권한도 해제됩니다.',
                'Allow search and browsing. Turning this off clears both permissions below.',
              )}
              checked={!!grant}
              disabled={busy}
              onChange={(e) => change(r.id, e.target.checked, false)}
            />
            <SettingSwitch
              label={label('MYBOX 원본 읽기', 'Read MYBOX originals')}
              description={label(
                '이 폴더와 하위 폴더의 파일 내용을 읽습니다. 팀 드라이브 원본 권한은 유지됩니다.',
                'Read contents in this folder and its descendants. Team Drive access is unchanged.',
              )}
              disabled={busy || !grant}
              checked={!!grant?.readOriginal}
              onChange={(e) =>
                change(r.id, true, !!grant?.create, e.target.checked)
              }
            />
            <SettingSwitch
              label={label('새 파일 생성', 'Create new files')}
              description={label(
                '쓰기 권한이 있는 연결에서만 생성합니다. 덮어쓰기와 삭제는 차단됩니다.',
                'Requires MCP write access. No overwrites or deletions.',
              )}
              disabled={busy || !grant}
              checked={!!grant?.create}
              onChange={(e) =>
                change(r.id, true, e.target.checked, !!grant?.readOriginal)
              }
            />
          </fieldset>
        );
      })}
      {error && <p role="alert"><UiMessage text={error}/></p>}
    </section>
  );
}
