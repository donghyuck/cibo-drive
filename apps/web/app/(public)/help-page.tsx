'use client';

import { useState } from 'react';
import { Download, ExternalLink, Copy } from 'lucide-react';
import { PolicyDocument } from './policy-document';
import { useDriveLocale } from '../drive-language';
import { ChatGPTWebGuide } from '../chatgpt-web-guide';
import plugin from '../chatgpt-plugin.json';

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
          '팀 가입 승인이나 드라이브 접근은 초대한 팀 관리자에게 요청하세요. 서비스 오류는 아래 양식으로 알려 주세요.',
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
          '데스크톱 전용으로 표시되면 웹에서 실행할 수 없습니다. ZIP을 가져와도 포함된 앱에 대한 접근 권한이 필요합니다. 팝업 차단과 ChatGPT 계정의 앱 사용 권한을 확인하세요.',
          'Desktop-only plugins cannot run on the web. Importing a ZIP still requires access to the included app. Check pop-up blocking and app access for your ChatGPT account.',
        ],
        [
          '관리자 승인 대기가 계속돼요',
          'Approval is still pending',
          '가입한 Google 계정을 확인하고 승인 상태 확인을 누르세요. 대기 중이면 초대한 관리자에게 가입 주소를 알려 주세요.',
          'Check your Google account and select Check approval status. If still pending, tell your administrator which address you used.',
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
      'Cibo Drive를 열고 초대받은 Google 계정으로 로그인하세요. 승인 대기 화면이 나오면 관리자가 승인한 후 승인 상태 확인을 누르세요.',
      'Open Cibo Drive and sign in with the Google account you were invited with. If approval is pending, select Check approval status after your administrator approves you.',
    ],
    [
      'install',
      'ChatGPT에 설치하기',
      'Install in ChatGPT',
      'ChatGPT 웹에서 플러그인 → 추가(+) → ZIP 파일 추가를 선택하고 아래 파일을 압축을 풀지 않고 올리세요. 버전 2.1.0을 확인하세요. MCP 주소와 OAuth 설정이 포함되어 있습니다.',
      'On ChatGPT web, open Plugins → Add (+) → Add ZIP file. Upload the file below without unzipping it. Check for version 2.1.0. It includes the MCP URL and OAuth settings.',
    ],
    [
      'connect',
      '계정 연결하기',
      'Connect your account',
      'Cibo Drive 카드에서 연결을 누르세요. Google 로그인 화면이 나오면 1단계와 같은 계정을 선택하세요. 권한 요청 화면에서 계정을 확인하고 쓸 기능만 체크하세요. 메일은 열람, 초안, 채팅 승인 발송 순서로 선택합니다. 프로젝트 전체 검색에는 저장소와 버전 관리 읽기가 필요합니다.',
      'Select Connect on the Cibo Drive card. If prompted, use the Google account from step one. Check the account and select only the services you need. For mail, select reading, drafting, then sending as needed. Project-wide search requires storage and repository read access.',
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
      'ChatGPT에서 Cibo Drive를 선택하고 “내가 볼 수 있는 팀 문서에서 이번 주 마감 일정을 찾아 출처와 함께 알려줘”라고 물어보세요. 팀 공간이 없다면 내 연결에서 비즈비 메일 열람을 허용한 뒤 “오늘 받은 업무 메일 제목만 보여줘”라고 해 보세요.',
      'Select Cibo Drive in ChatGPT and ask “Find deadlines this week in my team documents and cite the sources.” Without a team space, enable Bizbee mail reading in My connections and ask “List the subjects of today’s work emails.”',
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
        {i + 1}. {l(ko, en)}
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
          <div className="help-links">
            <a
              href={`/downloads/cibo-drive-${plugin.packageVersion}.zip`}
              download
            >
              <Download size={16} />
              Cibo Drive {plugin.packageVersion}
            </a>
            <a
              href="https://chatgpt.com/plugins"
              target="_blank"
              rel="noopener noreferrer"
            >
              ChatGPT {t('ui.plugins')} <ExternalLink size={15} />
            </a>
          </div>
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
