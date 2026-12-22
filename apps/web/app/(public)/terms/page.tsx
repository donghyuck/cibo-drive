import {UiText as LocalizedUiText} from '../../drive-language';
import { PolicyDocument } from '../policy-document';

export const metadata = {title: '서비스 이용약관 | Cibo Drive'};
const sections = [
  { id: "access", title: "가입과 접근 권한", body: <>
    <p><LocalizedUiText id="ui.users-apply-with-their-own-google"/></p>
  </> },
  { id: "documents", title: "자료 등록과 이용", body: <>
    <p><LocalizedUiText id="ui.users-must-have-the-right-to"/></p>
  </> },
  { id: "tools", title: "AI 도구와 문서 변경", body: <>
    <p><LocalizedUiText id="ui.when-connecting-an-external-tool-review"/></p>
  </> },
  { id: "personal", title: <LocalizedUiText id="policy.personal.heading"/>, body: <p><LocalizedUiText id="policy.terms.external"/></p> },
  { id: "backup", title: <LocalizedUiText id="policy.backup.heading"/>, body: <p><LocalizedUiText id="policy.terms.backup"/></p> },
  { id: "termination", title: "이용 종료와 서비스 변경", body: <>
    <p><LocalizedUiText id="ui.to-stop-using-a-tool-revoke"/></p>
    <p><LocalizedUiText id="ui.for-information-on-privacy-and-exercising"/> <a href="/privacy"><LocalizedUiText id="ui.privacy-policy"/></a><LocalizedUiText id="ui.text"/></p>
  </> },
];

export default function Terms() {
  return <PolicyDocument title={<LocalizedUiText id="ui.terms-of-service"/>} introduction={<LocalizedUiText id="ui.these-terms-apply-when-members-store"/>} sections={sections} />;
}
