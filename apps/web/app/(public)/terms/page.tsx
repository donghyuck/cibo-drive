import { UiText as LocalizedUiText } from '../../../src/shared/i18n/drive-language';
import { PolicyDocument } from '../policy-document';

export const metadata = { title: '서비스 이용약관 | Cibo Drive' };
const sections = [
  {
    id: 'access',
    title: <LocalizedUiText id="policy.terms.accessHeading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.users-apply-with-their-own-google" />
        </p>
        <p>
          <LocalizedUiText id="policy.terms.access" />
        </p>
      </>
    ),
  },
  {
    id: 'documents',
    title: <LocalizedUiText id="policy.terms.documentsHeading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.users-must-have-the-right-to" />
        </p>
        <p>
          <LocalizedUiText id="policy.terms.share" />
        </p>
      </>
    ),
  },
  {
    id: 'tools',
    title: <LocalizedUiText id="policy.terms.toolsHeading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.when-connecting-an-external-tool-review" />
        </p>
        <p>
          <LocalizedUiText id="policy.terms.confirm" />
        </p>
        <p>
          <LocalizedUiText id="policy.terms.svn" />
        </p>
      </>
    ),
  },
  {
    id: 'personal',
    title: <LocalizedUiText id="policy.personal.heading" />,
    body: (
      <p>
        <LocalizedUiText id="policy.terms.external" />
      </p>
    ),
  },
  {
    id: 'backup',
    title: <LocalizedUiText id="policy.backup.heading" />,
    body: (
      <p>
        <LocalizedUiText id="policy.terms.backup" />
      </p>
    ),
  },
  {
    id: 'support',
    title: <LocalizedUiText id="policy.support" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="policy.terms.support" />
        </p>
        <p>
          <LocalizedUiText id="policy.supportRetention" />
        </p>
        <p>
          <a href="/support#contact">
            <LocalizedUiText id="public.support" />
          </a>
        </p>
      </>
    ),
  },
  {
    id: 'termination',
    title: <LocalizedUiText id="policy.terms.terminationHeading" />,
    body: (
      <>
        <p>
          <LocalizedUiText id="ui.to-stop-using-a-tool-revoke" />
        </p>
        <p>
          <LocalizedUiText id="ui.for-information-on-privacy-and-exercising" />{' '}
          <a href="/privacy">
            <LocalizedUiText id="ui.privacy-policy" />
          </a>
          <LocalizedUiText id="ui.text" />
        </p>
      </>
    ),
  },
];

export default function Terms() {
  return (
    <PolicyDocument
      title={<LocalizedUiText id="ui.terms-of-service" />}
      introduction={
        <LocalizedUiText id="ui.these-terms-apply-when-members-store" />
      }
      sections={sections}
    />
  );
}
