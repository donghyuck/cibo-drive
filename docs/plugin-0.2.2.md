# Cibo Drive 0.2.2 추가 권한 검증

기존 포털 초안 0.2.1과 발급된 연결은 유지한다. 새 ZIP은 최초에 documents:read만 요청한다. 팀 공간이 없으면 팀 자료에 접근할 수 없다. ChatGPT 읽기 전용 신규 승인에는 원본 다운로드를 포함하지 않는다.

## 추가 승인

사용자가 요청한 기능에 해당하는 request_*_access 도구만 사용한다. 승인 도구는 자료를 조회하거나 변경하지 않는다. 기본 범위와 다음 범위를 MCP 인증 요청에 명시한다.

| 기능 | 추가 범위 |
|---|---|
| mail_read → mail_draft → mail_send | mail:read → mail:draft → mail:send 순으로 앞 단계 포함 |
| storage_read | storage:read |
| storage_create | storage:read, storage:write, documents:write |
| repository_read | repository:read |
| project_read | repository:read, storage:read |
| project_mail | project_read 범위와 mail:read |
| svn_proposal | project_read 범위와 repository:write |

팀 공간이 없는 계정은 메일과 GitLab 조회만 해당한다. 실제 서비스 연결과 사용자별 권한은 별도로 검사한다. 취소하면 중단한다. 새 토큰의 범위는 실제 승인 결과를 따른다. 이전 토큰의 권한을 합치지 않는다. 새 연결에서는 발송 위임과 초안의 연결이 일치하는지 다시 확인한다. 메일 발송이나 커밋 승인으로 간주하지 않는다.

## 출시 전 확인

격리 시험은 MCP 인증 요청과 별도로 시작한 OAuth 승인 후의 권한을 검사한다. 실제 ChatGPT가 추가 승인 창을 열고 승인 후 도구 목록을 갱신하는지, 취소 시 기존 연결을 계속 사용하는지는 별도 시험 연결로 확인한다. 미지원 시 반복 요청하지 않는다.

[OpenAI UI 가이드](https://developers.openai.com/plugins/concepts/ui-guidelines)를 기준으로 도서 카드의 중복 링크를 제거하고 키보드 포커스, 펼치기 영역, 한영 문구를 조정했다. 실제 호스트에서 좁은 화면과 확대 표시, 다크 모드 대비를 추가 확인한다.
