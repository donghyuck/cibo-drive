import { UiText as LocalizedUiText } from '../../../src/shared/i18n/drive-language';
import { PolicyDocument } from '../policy-document';

export const metadata = { title: '개인정보 처리방침 | Cibo Drive' };
const sections = [
  {
    id: 'account',
    title: <LocalizedUiText id="policy.login" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.when-you-sign-in-with-google" />
        </p>
        <p>
          <LocalizedUiText id="policy.preferences" />
        </p>
        <p>
          <LocalizedUiText id="policy.diagnostics" />
        </p>
      </>
    ),
  },
  {
    id: 'documents',
    title: <LocalizedUiText id="policy.documents" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.original-files-are-stored-in-private" />
        </p>
        <p>
          <LocalizedUiText id="policy.share" />
        </p>
      </>
    ),
  },
  {
    id: 'providers',
    title: <LocalizedUiText id="policy.providers" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.the-service-sends-extracted-text-passages" />
        </p>
        <p>
          <LocalizedUiText id="ui.when-you-search-with-external-tools" />{' '}
          <a href="https://openai.com/policies/privacy-policy/">
            <LocalizedUiText id="ui.openai-privacy-policy" />
          </a>{' '}
          ·{' '}
          <a href="https://policies.google.com/privacy">
            <LocalizedUiText id="ui.google-privacy-policy" />
          </a>
        </p>
      </>
    ),
  },
  {
    id: 'mail',
    title: <LocalizedUiText id="policy.mail" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="policy.mailAccount" />
        </p>
        <p>
          <LocalizedUiText id="ui.when-personal-mail-reading-is-enabled" />
        </p>
        <p>
          <LocalizedUiText id="ui.when-mail-sending-is-allowed-drafts" />
        </p>
      </>
    ),
  },
  {
    id: 'personal',
    title: <LocalizedUiText id="policy.personal.heading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="policy.personal.description" />
        </p>
        <p>
          <LocalizedUiText id="policy.cloud" />
        </p>
        <p>
          <LocalizedUiText id="policy.project" />
        </p>
        <p>
          <LocalizedUiText id="policy.personal.renewal" />
        </p>
      </>
    ),
  },
  {
    id: 'backup',
    title: <LocalizedUiText id="policy.backup.heading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="policy.backup.description" />
        </p>
        <p>
          <LocalizedUiText id="policy.backupRetention" />
        </p>
      </>
    ),
  },
  {
    id: 'retention',
    title: <LocalizedUiText id="policy.retention" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.account-and-permission-information-is-used" />
        </p>
        <p>
          <LocalizedUiText id="policy.accountRetention" />
        </p>
        <p>
          <LocalizedUiText id="policy.purge" />
        </p>
        <p>
          <LocalizedUiText id="ui.when-file-content-is-replaced-the" />
        </p>
        <p>
          <LocalizedUiText id="ui.manual-mcp-tokens-are-valid-for" />
        </p>
      </>
    ),
  },
  {
    id: 'support',
    title: <LocalizedUiText id="policy.support" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="public.supportData" />
        </p>
        <p>
          <LocalizedUiText id="policy.supportRetention" />
        </p>
      </>
    ),
  },
  {
    id: 'requests',
    title: <LocalizedUiText id="policy.requests" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.contact-the-team-administrator-who-invited" />
        </p>
        <p>
          <a href="/support#contact">
            <LocalizedUiText id="public.support" />
          </a>
        </p>
      </>
    ),
  },
];

export default function Privacy() {
  return (
    <PolicyDocument
      title={<LocalizedUiText id="ui.privacy-policy" />}
      introduction={
        <LocalizedUiText id="ui.cibo-drive-processes-the-following-information" />
      }
      sections={sections}
    />
  );
}
