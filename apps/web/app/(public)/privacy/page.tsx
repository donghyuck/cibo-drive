import {UiText as LocalizedUiText} from '../../drive-language';
import { PolicyDocument } from '../policy-document';

export const metadata = {title: '개인정보 처리방침 | Cibo Drive'};
const sections = [
  { id: "account", title: "로그인과 권한 관리", body: <>
    <p><LocalizedUiText id="ui.when-you-sign-in-with-google"/></p>
  </> },
  { id: "documents", title: "문서와 작업 이력", body: <>
    <p><LocalizedUiText id="ui.original-files-are-stored-in-private"/></p>
  </> },
  { id: "providers", title: "질문 검색과 외부 서비스", body: <>
    <p><LocalizedUiText id="ui.the-service-sends-extracted-text-passages"/></p>
    <p><LocalizedUiText id="ui.when-mail-sending-is-allowed-drafts"/></p>
    <p><LocalizedUiText id="ui.when-personal-mail-reading-is-enabled"/></p>
    <p><LocalizedUiText id="ui.when-you-search-with-external-tools"/> <a href="https://openai.com/policies/privacy-policy/"><LocalizedUiText id="ui.openai-privacy-policy"/></a> · <a href="https://policies.google.com/privacy"><LocalizedUiText id="ui.google-privacy-policy"/></a></p>
  </> },
  { id: "personal", title: <LocalizedUiText id="policy.personal.heading"/>, body: <><p><LocalizedUiText id="policy.personal.description"/></p><p><LocalizedUiText id="policy.personal.renewal"/></p></> },
  { id: "backup", title: <LocalizedUiText id="policy.backup.heading"/>, body: <p><LocalizedUiText id="policy.backup.description"/></p> },
  { id: "retention", title: "보관과 삭제", body: <>
    <p><LocalizedUiText id="ui.account-and-permission-information-is-used"/></p>
    <p><LocalizedUiText id="ui.when-file-content-is-replaced-the"/></p>
    <p><LocalizedUiText id="ui.manual-mcp-tokens-are-valid-for"/></p>
  </> },
  { id: "requests", title: "열람·정정·삭제 및 처리정지 요청", body: <>
    <p><LocalizedUiText id="public.supportData"/> <a href="/support#contact"><LocalizedUiText id="public.support"/></a></p>
    <p><LocalizedUiText id="ui.contact-the-team-administrator-who-invited"/></p>
  </> },
];

export default function Privacy() {
  return <PolicyDocument title={<LocalizedUiText id="ui.privacy-policy"/>} introduction={<LocalizedUiText id="ui.cibo-drive-processes-the-following-information"/>} sections={sections} />;
}
