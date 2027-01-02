'use client';

import { useState } from 'react';
import { Download, ExternalLink, Copy } from 'lucide-react';
import { PolicyDocument } from './policy-document';
import { useDriveLocale } from '../../src/shared/i18n/drive-language';
import { ChatGPTWebGuide } from '../../src/features/workspace/chatgpt-web-guide';
import {Manual} from './showcase';
import plugin from '../../src/shared/config/chatgpt-plugin.json';

export function HelpPage({ support = false }: { support?: boolean }) {
  const { label: l, t } = useDriveLocale();
  const [copy, setCopy] = useState<'done' | 'manual'>();
  const template = l(
    '사용 환경(웹/앱, 기기)\n문제가 생긴 시각과 시간대\n어느 단계에서 무엇을 눌렀나요?\n예상한 결과와 실제 결과\n개인정보를 지운 오류 문구',
    'Device and browser or app\nTime and time zone\nSteps to reproduce\nExpected and actual results\nError message without personal data',
  );
  const contact = (
    <>
      <p>
        {l(
          '팀 초대나 드라이브 읽기 권한은 팀 관리자에게 요청하세요. 서비스 오류는 아래 양식으로 알려 주세요.',
          'For membership or drive access, contact your team administrator. Report service problems using the form below.',
        )}
      </p>
      <p>
        {l(
          '비밀번호, 인증 코드, API 키, 메일 원문이나 업무 문서는 보내지 마세요.',
          'Never include passwords, login codes, API keys, email contents or work documents.',
        )}
      </p>
      <p>{t('public.supportData')}</p>
      <p>{t('policy.supportRetention')}</p>
      <a href="/privacy#requests">{t('public.privacy')}</a>
      <div className="help-links">
        <a
          href="https://docs.google.com/forms/d/e/1FAIpQLScV3pULJBgjIN0eJfpva4I-01y4WDzRjigUyQOHOF8gDDBFmg/viewform"
          target="_blank"
          rel="noopener noreferrer"
        >
          {l('Google 설문지로 문의하기', 'Contact us via Google Forms')}{' '}
          <ExternalLink size={16} />
        </a>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(template);
              setCopy('done');
            } catch {
              setCopy('manual');
            }
          }}
        >
          <Copy size={16} />
          {l('문의 양식 복사', 'Copy report template')}
        </button>
      </div>
      <div role="status">
        {copy === 'done' ? (
          l(
            '복사했습니다. 문의 내용에 붙여 넣고 작성하세요.',
            'Copied. Paste the template into your message and fill it in.',
          )
        ) : copy === 'manual' ? (
          <pre>{template}</pre>
        ) : null}
      </div>
    </>
  );
  const issues = [
    [
      'install',
      '설치·로그인',
      'Installation and sign-in',
      [
        [
          '같은 이름의 플러그인이 있다고 나와요',
          'A plugin with this name already exists',
          '플러그인에서 Cibo Drive를 검색하세요. 기존 카드에서 연결을 선택하세요. 다시 설치하려고 제작 원본을 삭제할 필요는 없습니다.',
          'Find Cibo Drive in Plugins and select Connect on its existing card. Leave the original plugin in place.',
        ],
        [
          '연결 버튼이 없거나 로그인 전에 멈춰요',
          'Connect is missing or sign-in never starts',
          '데스크톱 전용으로 보이는 ZIP은 웹에서 열리지 않습니다. 아래의 ‘ChatGPT 웹에서 MCP 등록하기’를 따라 하세요. 이미 웹으로 연결했다면 그 항목을 다시 사용하세요.',
          'A desktop-only ZIP cannot run on the web. Use the MCP guide below or reuse your existing web connection.',
        ],
        [
          '탈퇴한 계정을 복구할 수 있나요?',
          'Can I restore a closed account?',
          '설정 → 계정에서 회원 탈퇴를 선택하세요. 30일 안에 같은 Google 계정으로 로그인하면 개인 설정과 연결 정보를 복구할 수 있어요. 팀은 재초대, AI는 재승인이 필요합니다. 관리자가 즉시 삭제한 계정은 복구할 수 없습니다.',
          'Choose Settings → Account → Close account. Sign in with the same Google account within 30 days to restore personal settings and connections. Team invitations and AI access must be renewed. Immediate administrator deletion is permanent.',
        ],
        [
          '팀이 보이지 않아요',
      'Why can’t I see a team?',
      '관리자에게 가입 이메일을 알려 주세요. 관리자가 멤버 관리에서 팀을 선택해 초대하면 홈에서 수락하세요. 팀 파일은 드라이브 권한을 받은 후에 보입니다.',
      'Give your sign-in email to an administrator. They can invite you from Members. Accept on the home screen. Drive access is granted separately.',
        ],
      ],
    ],
    [
      'access',
      '자료와 권한',
      'Files and permissions',
      [
        [
          '팀 드라이브나 파일이 보이지 않아요',
          'A team drive or file is missing',
          '팀 공간이 없는 계정은 개인 서비스부터 연결하세요. 팀 자료는 해당 드라이브의 읽기 권한을 요청하세요. 개인 파일은 연결한 폴더와 에이전트 읽기 설정을 확인하세요.',
          'Without a team space, connect a personal service first. Ask for read access to the specific team drive. For personal files, check the linked folder and agent permissions.',
        ],
        [
          '조회는 되는데 업로드할 수 없어요',
          'I can read but cannot upload',
          'OneDrive는 내 연결에서 쓰기 권한 추가를 선택하세요. 팀 드라이브는 생성과 수정을 구분하므로 필요한 작업의 권한을 요청하세요.',
          'For OneDrive, select Add write access in My connections. For a team drive, request Create for new files or Edit for existing ones.',
        ],
        [
          '인증이 만료됐어요',
          'My connection expired',
          '기존 연결을 해제하지 말고 같은 계정으로 인증을 갱신하세요. 다른 계정으로 열리면 계정 선택 화면으로 돌아가세요.',
          'Keep the connection and renew with the same account. If the wrong account opens, return to the account picker.',
        ],
      ],
    ],
    [
      'mail',
      '메일 발송',
      'Email delivery',
      [
        [
          '웹에서 다시 승인하라고 해요',
          'I am asked to approve again on the web',
          '비즈비 메일 설정에서 발송을 허용하고 채팅에서 승인 후 바로 발송을 켜세요. 연결이 여러 개면 사용할 연결을 선택하세요. 새 초안부터 적용됩니다.',
          'Enable sending in Bizbee settings and turn on sending after chat approval. If you have multiple connections, select the intended one. This applies to new drafts.',
        ],
        [
          '초안이 만료됐거나 발송 결과가 불확실해요',
          'My draft expired or delivery is uncertain',
          '승인 기한은 30분입니다. 먼저 발송 상태를 확인하세요. 미발송 만료가 확인되면 같은 내용으로 다시 작성하고 새로 승인하세요. 결과가 불분명하면 재발송하지 말고 수신 여부를 확인하세요.',
          'Approval expires after 30 minutes. Check the status first. Only recreate and approve a draft if it expired unsent. If delivery is uncertain, verify receipt before sending again.',
        ],
      ],
    ],
  ] as const;
  const steps = [
    [
      'start',
      'Google로 로그인하기',
      'Sign in with Google',
      'Google 계정으로 로그인하면 별도 승인 없이 개인 공간이 열립니다. 개인 드라이브나 메일을 직접 연결하세요. 팀 참여는 관리자 초대가 필요합니다.',
      'Sign in with Google to start immediately in your personal space. Connect your own drives or mail. Joining a team requires an administrator invitation.',
    ],
    [
      'install',
      'ChatGPT 웹에 연결하기',
      'Connect on ChatGPT web',
      'ChatGPT 플러그인에서 Cibo Drive를 찾아 연결하세요. 목록에 없으면 아래 등록 안내를 펼치세요. 웹에서는 ZIP이 필요 없어요.',
      'Connect Cibo Drive from ChatGPT Plugins. If it is missing, expand the setup instructions below. You do not need a ZIP on the web.',
    ],
    [
      'connect',
      '계정 연결하기',
      'Connect your account',
      'Cibo Drive 카드에서 연결을 누르세요. Google 로그인 화면이 나오면 1단계와 같은 계정을 선택하세요. 승인 화면에서 필요한 권한만 선택하세요. 문서 검색에는 메일 발송이나 파일 수정 권한이 필요하지 않습니다. 승인 후에도 같은 요청이 반복되면 중단하고 선택한 계정과 승인 범위를 확인하세요.',
      'Select Connect on the Cibo Drive card. If prompted, use the Google account from step one. Approve only the permissions you need. Document search does not require sending mail or editing files. If the same prompt repeats after approval, stop and check the selected account and granted scopes.',
    ],
    [
      'storage',
      '자료가 있는 폴더 연결하기',
      'Choose a folder',
      'Cibo Drive에서 플러그인 → 둘러보기 → 저장소에서 Google Drive 또는 Microsoft OneDrive를 선택하세요. 읽기만 할 때는 쓰기 권한을 끈 채 연결하세요. 서비스에 로그인한 뒤 폴더 선택 → 이 폴더 연결을 누르세요.',
      'In Cibo Drive, open Plugins → Browse → Storage and choose Google Drive or Microsoft OneDrive. Leave write access off for reading. Connect, sign in to the provider, choose a folder and select Link this folder.',
    ],
    [
      'permissions',
      '읽을 수 있는 범위 정하기',
      'Choose what can be read',
      'Google의 동의 화면은 드라이브 전체 읽기를 요청합니다. Cibo Drive에서 필요한 폴더만 연결하고 내 연결에서 에이전트가 읽을 수 있는 자료를 확인하세요. 팀 드라이브는 관리자가 허용한 범위에서 바로 사용할 수 있습니다.',
      'Google requests read access across your Drive. Link only the folders you need in Cibo Drive and check agent access in My connections. Your administrator controls access to team drives.',
    ],
    [
      'mail',
      '메일 읽기와 발송 설정하기',
      'Set up email access',
      '메일을 쓰려면 플러그인 → 내 연결에서 해당 메일 주소의 설정을 여세요. 메일 열람을 켠 뒤 필요한 경우에만 첨부파일 읽기와 승인 후 메일 발송을 켜세요. 같은 서비스에 계정이 여러 개라면 발신 주소 전체를 지정하세요.',
      'In Plugins → My connections, open the settings for your email address. Enable mail reading. Allow attachment reading and sending after approval only if needed. If you have several accounts with one service, specify the full sender address.',
    ],
    [
      'try',
      '첫 질문 하기',
      'Ask your first question',
      '드라이브 홈에서 사용할 자료를 선택하고 ‘질문 복사’를 누르세요. ChatGPT에서 Cibo Drive와 같은 계정을 선택해 붙여 넣으세요. 팀 문서는 초대 수락 후 별도 읽기 권한이 있어야 보여요.',
      'Choose a source on Drive home and copy the question. Select Cibo Drive and the same account in ChatGPT, then paste it. Team documents require separate read access after joining.',
    ],
    [
      'renew',
      '기존 연결 갱신하기',
      'Renew an existing connection',
      '만료 안내가 보이면 Cibo Drive → 플러그인 → 내 연결에서 해당 저장소 설정을 여세요. 인증 갱신을 누르고 기존 서비스 계정으로 로그인하세요. 돌아온 뒤 기존 폴더가 열리는지 확인하세요.',
      'When an expiry notice appears, open Cibo Drive → Plugins → My connections. Open the storage settings, select Renew authentication and sign in with the original provider account. Reopen the linked folder to check access.',
    ],
  ] as const;
  const guide = steps.map(([id, ko, en, bodyKo, bodyEn], i) => ({
    id,
    title: (
      <>
        {id === 'renew' ? 10 : i + 1}. {l(ko, en)}
      </>
    ),
    body: (
      <>
        <p>{l(bodyKo, bodyEn)}</p>
        {id === 'start' && (
          <div className="help-links">
            <a href="/">{t('public.openDrive')}</a>
          </div>
        )}
        {id === 'install' && (
          <>
          <ChatGPTWebGuide />
          <div className="help-links">
            <a
              href="https://chatgpt.com/plugins"
              target="_blank"
              rel="noopener noreferrer"
            >
              ChatGPT {t('ui.plugins')} <ExternalLink size={15} />
            </a>
          </div>
          <details className="web-mcp-help"><summary>{l('데스크톱 시험용 다운로드','Desktop test download')}</summary>
            <a
              href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`}
              download
            >
              <Download size={16} />
              {l('데스크톱 시험용 ZIP','Desktop test ZIP')} · {plugin.packageVersion}
            </a>
          </details>
          </>
        )}
        {id === 'connect' && (
          <a href="/support#install">
            {l('연결이 안 될 때', 'Troubleshoot sign-in')}
          </a>
        )}
        {id === 'mail' && (
          <a href="/support#mail">
            {l('메일 발송 문제 해결', 'Troubleshoot email delivery')}
          </a>
        )}
        {id === 'renew' && <a href="/support#access">{t('public.support')}</a>}
      </>
    ),
  }));
  const faq = issues.map(([id, ko, en, items]) => ({
    id,
    title: <>{l(ko, en)}</>,
    body: (
      <>
        {items.map(([q, e, a, b]) => (
          <details key={q}>
            <summary>{l(q, e)}</summary>
            <p>{l(a, b)}</p>
          </details>
        ))}
        {id === 'install' && <ChatGPTWebGuide />}
        <a
          href={
            id === 'mail'
              ? '/guide#try'
              : id === 'install'
                ? '/guide#install'
                : '/guide#renew'
          }
        >
          {t('public.guide')}
        </a>
      </>
    ),
  }));
  if (!support) return <Manual steps={guide} faq={faq}/>;
  return (
    <div className="help-document">
      <PolicyDocument
        showDate={false}
        title={t(support ? 'public.support' : 'public.guide')}
        introduction={
          support
            ? l(
                '문제가 생긴 단계를 선택하세요. 해결되지 않으면 문의해 주세요.',
                'Choose the step where you got stuck, or contact us for help.',
              )
            : l(
                '처음 한 번만 연결하면 다음부터는 ChatGPT에서 바로 질문할 수 있습니다.',
                'Connect once, then ask questions from ChatGPT.',
              )
        }
        sections={
          support
            ? [
                ...faq,
                {
                  id: 'contact',
                  title: <>{l('문의하기', 'Contact us')}</>,
                  body: contact,
                },
              ]
            : guide
        }
      />
    </div>
  );
}
