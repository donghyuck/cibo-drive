# M1 PostgreSQL 물리명 대조표

행정안전부가 공공데이터포털에 게시한 8차(2025년 11월) [공통표준용어 CSV](https://www.data.go.kr/data/15156379/fileData.do)와 [공통표준단어 CSV](https://www.data.go.kr/data/15156439/fileData.do)를 기준으로 작성했다. PostgreSQL 식별자는 소문자로 표기한다. 테이블은 업무 개체의 단어 조합으로 명명했다. 컬럼의 등록 용어는 의미와 영문약어를 대조했으며, 표준 도메인은 참고값으로 병기했다. 이번 이전은 물리명 변경으로 자료형과 기존 값은 유지한다.

| 종류 | 기존 물리명 | 새 물리명 | 근거 |
|---|---|---|---|
| 테이블 | `accounts` | `user_acnt` | 표준단어 조합 · 사용자 + 계정 |
| 컬럼 | `accounts.id` | `user_acnt.acnt_idntfr` | 표준단어 조합 · 계정 + 식별자 |
| 컬럼 | `accounts.issuer` | `user_acnt.oidc_issuer` | 프로젝트 조합 · OIDC + 발급자 클레임 |
| 컬럼 | `accounts.subject` | `user_acnt.oidc_subject` | 프로젝트 조합 · OIDC + 사용자 클레임 |
| 컬럼 | `accounts.email` | `user_acnt.user_eml_addr` | 등록 용어 사용자이메일주소 · USER_EML_ADDR · 주소V320 |
| 컬럼 | `accounts.status` | `user_acnt.acnt_stts_cd` | 표준단어 조합 · 계정 + 상태 + 코드 |
| 컬럼 | `accounts.role` | `user_acnt.role_cd` | 표준단어 조합 · 역할 + 코드 |
| 테이블 | `spaces` | `doc_space` | 프로젝트 조합 · 문서 + 공간 |
| 컬럼 | `spaces.id` | `doc_space.doc_space_idntfr` | 프로젝트 조합 · 문서 + 공간 + 식별자 |
| 컬럼 | `spaces.name` | `doc_space.doc_space_nm` | 프로젝트 조합 · 문서 + 공간 + 명 |
| 테이블 | `memberships` | `doc_space_acs_authrt` | 프로젝트 조합 · 문서 + 공간 + 접근 + 권한 |
| 컬럼 | `memberships.account_id` | `doc_space_acs_authrt.acnt_idntfr` | 표준단어 조합 · 계정 + 식별자 |
| 컬럼 | `memberships.space_id` | `doc_space_acs_authrt.doc_space_idntfr` | 프로젝트 조합 · 문서 + 공간 + 식별자 |
| 테이블 | `sessions` | `lgn_ssn` | 표준단어 조합 · 로그인 + 세션 |
| 컬럼 | `sessions.digest` | `lgn_ssn.ssn_tkn_sha256` | 프로젝트 조합 · 세션 + 토큰 + SHA-256 |
| 컬럼 | `sessions.account_id` | `lgn_ssn.acnt_idntfr` | 표준단어 조합 · 계정 + 식별자 |
| 컬럼 | `sessions.expires_at` | `lgn_ssn.expry_dt` | 등록 용어 만료일시 · EXPRY_DT · 연월일시분초D |
| 테이블 | `entries` | `doc_artcl` | 표준단어 조합 · 문서 + 항목 |
| 컬럼 | `entries.id` | `doc_artcl.artcl_idntfr` | 표준단어 조합 · 항목 + 식별자 |
| 컬럼 | `entries.space_id` | `doc_artcl.doc_space_idntfr` | 프로젝트 조합 · 문서 + 공간 + 식별자 |
| 컬럼 | `entries.parent_id` | `doc_artcl.up_artcl_idntfr` | 표준단어 조합 · 상위 + 항목 + 식별자 |
| 컬럼 | `entries.name` | `doc_artcl.artcl_nm` | 등록 용어 항목명 · ARTCL_NM · 명V100 |
| 컬럼 | `entries.object_key` | `doc_artcl.s3_objt_key` | 프로젝트 조합 · S3 + 객체 + 객체 키 |
| 컬럼 | `entries.created_by` | `doc_artcl.creatr_acnt_idntfr` | 표준단어 조합 · 생성자 + 계정 + 식별자 |
| 테이블 | `changes` | `chg_hstry` | 표준단어 조합 · 변경 + 이력 |
| 컬럼 | `changes.id` | `chg_hstry.chg_hstry_sn` | 등록 용어 변경이력일련번호 · CHG_HSTRY_SN · 일련번호N22 |
| 컬럼 | `changes.actor` | `chg_hstry.oprtr_acnt_idntfr` | 표준단어 조합 · 작업자 + 계정 + 식별자 |
| 컬럼 | `changes.action` | `chg_hstry.job_type_cd` | 표준단어 조합 · 작업 + 유형 + 코드 |
| 컬럼 | `changes.target` | `chg_hstry.trgt_idntfr` | 표준단어 조합 · 대상 + 식별자 |
| 컬럼 | `changes.recorded_at` | `chg_hstry.rcd_dt` | 등록 용어 기록일시 · RCD_DT · 연월일시분초D |
| 신규 컬럼 | — | `doc_artcl.file_sz` | 등록 용어 파일크기 · FILE_SZ · 바이트 |
| 신규 컬럼 | — | `doc_artcl.reg_dt` | 등록 용어 등록일시 · REG_DT |
| 신규 테이블 | — | `mcp_acs_tkn` | 사용자별 문서 공간 MCP 접근 토큰 |
| 신규 컬럼 | — | `mcp_acs_tkn.tkn_idntfr` | 토큰 관리 식별자 |
| 신규 컬럼 | — | `mcp_acs_tkn.acnt_idntfr` | 계정 식별자 |
| 신규 컬럼 | — | `mcp_acs_tkn.doc_space_idntfr` | 발급 당시 문서 공간 식별자 |
| 신규 컬럼 | — | `mcp_acs_tkn.tkn_nm` | 토큰명 · 사용자가 지정한 연결 이름 |
| 신규 컬럼 | — | `mcp_acs_tkn.tkn_sha256` | 프로젝트 조합 · 토큰 + SHA-256 |
| 신규 컬럼 | — | `mcp_acs_tkn.reg_dt` | 등록일시 · REG_DT |
| 신규 컬럼 | — | `mcp_acs_tkn.expry_dt` | 만료일시 · EXPRY_DT |
| 신규 컬럼 | — | `doc_artcl_txt.thmb_img` | 프로젝트 용어 · 목록용 축소 이미지 |
| 신규 컬럼 | — | `doc_artcl_txt.thmb_cn` | 프로젝트 용어 · 목록용 본문 발췌 |
| 신규 컬럼 | — | `doc_artcl_txt.thmb_prcs_yn` | 프로젝트 용어 · 썸네일 처리 여부 |
| 신규 테이블 | — | `doc_artcl_txt` | 표준단어 조합 · 문서 + 항목 + 텍스트 |
| 신규 컬럼 | — | `doc_artcl_txt.artcl_idntfr` | 문서 항목 식별자 · 원본 파일 외래 키 |
| 신규 컬럼 | — | `doc_artcl_txt.prcs_stts_cd` | 표준단어 조합 · 처리 + 상태 + 코드 |
| 신규 컬럼 | — | `doc_artcl_txt.src_sctn_list` | 표준단어 조합 · 출처 + 구간 + 목록 |
| 신규 컬럼 | — | `doc_artcl_txt.srch_sctn_list` | 프로젝트 조합 · 검색 + 구간 + 목록 · 원본 파일별 순서가 있는 JSON 배열 |
| 신규 컬럼 | — | `doc_artcl_txt.fail_rsn` | 등록 용어 실패사유 · FAIL_RSN |
| 신규 컬럼 | — | `doc_artcl.del_dt` | 삭제일시 · DEL_DT · 논리 삭제 시각 |
| 신규 컬럼 | — | `doc_artcl.del_grp_idntfr` | 프로젝트 조합 · 삭제 + 그룹 + 식별자 · 함께 복원하는 하위 트리 루트 ID |
| 신규 컬럼 | — | `doc_artcl_txt.idx_stts_cd` | 프로젝트 조합 · 색인 상태 코드 |
| 신규 컬럼 | — | `doc_artcl_txt.idx_mdl_nm` | 프로젝트 조합 · 색인 모델명과 차원 |
| 신규 컬럼 | — | `doc_artcl_txt.idx_fail_rsn` | 프로젝트 조합 · 색인 실패 사유 |
| 신규 테이블 | — | `doc_sctn_idx` | 프로젝트 조합 · 문서 구간 색인 |
| 신규 컬럼 | — | `doc_sctn_idx.artcl_idntfr` | 원본 문서 항목 식별자 |
| 신규 컬럼 | — | `doc_sctn_idx.sctn_sn` | 구간 순번 · 0부터 시작 |
| 신규 컬럼 | — | `doc_sctn_idx.emb_vctr` | 프로젝트 용어 · 임베딩 벡터 |

`space`는 팀의 문서 공간을 가리키는 프로젝트 단어다. OIDC의 발급자·사용자 클레임, 세션 토큰의 해시 알고리즘, S3 객체 키는 연동 규격상의 의미를 보존한다. 내부 계정 UUID에는 식별자(IDNTFR)를 사용한다. 파일·폴더 항목명은 기존 최대 200자 정책을 유지하므로 명V100과 길이가 다르다. 계정 상태·역할의 실제 코드값은 프로젝트에서 관리한다.


공통 자료 유형과 선택 재처리에 쓰는 물리명은 다음과 같습니다. 기존 유형 코드는 파일에 연결된 식별자로 유지합니다.

| 물리명 | 의미 |
| --- | --- |
| `doc_type_def.doc_type_cd` | 문서 유형 코드 |
| `doc_type_def.doc_type_nm` | 문서 유형명 |
| `doc_type_def.doc_type_expln` | 문서 유형 설명 |
| `doc_type_def.clsfc_term_list` | 자동 분류에 사용할 분류 단어 목록 |
| `doc_type_def.use_yn` | 자동 분류 대상 유형 여부 |
| `doc_artcl_txt.catalog_auto_yn` | 새 원본의 분류·키워드 자동 처리 여부 |
| `doc_artcl_txt.catalog_req_yn` | 운영자가 요청한 선택 재처리 여부 |
| `doc_artcl_txt.catalog_fail_rsn` | 분류·키워드 처리 실패 사유 |

## MCP 원본 다운로드 (049)

| 물리명 | 의미 |
| --- | --- |
| `mcp_acs_tkn.original_read_yn` | 연결별 원본 파일 다운로드 동의 여부. 기본값은 거부 |
| `mcp_download_request.ticket_hash` | 일회용 다운로드 토큰의 SHA-256 |
| `token_id`, `file_id` | 권한을 확인할 연결 및 원본 파일 식별자 |
| `revision`, `storage_id`, `object_key` | 발급 당시 파일 버전, 저장소 및 객체 키 |
| `expires_at` | 다운로드 승인 만료 시각 |

다운로드 요청 데이터는 백업 대상에서 제외한다. 연결 또는 파일을 영구 삭제하면 관련 요청도 삭제한다.

## AI 작업 폴더 (050)

| 물리명 | 의미 |
| --- | --- |
| `ai_folder_policy.folder_id`, `space_id` | 폴더와 소속 팀. 정책이 없으면 상위 정책을 상속 |
| `mode` | 작업 시작점(work), 하위 제한(limit), 접근 차단(blocked) |
| `allow_create`, `allow_update`, `allow_delete` | 상위 정책 및 연결 권한과 함께 적용할 허용 범위 |
| `manager_id`, `delegated` | 하위 정책 담당자와 위임을 통해 설정된 정책 여부 |
| `version` | 동시 변경 충돌을 검출하는 정책 버전 UUID |
| `ai_policy_history` | 팀, 폴더, 변경자, 변경 시각과 정책 변경 전후 JSON |

두 테이블은 복구 대상이다. AI 접근 검사는 현재 경로와 저장소 소유권을 조회한다. 상위 폴더 이동 후 이전 경로의 권한을 재사용하지 않는다.

## MCP 파일 재작업 (051)

| 물리명 | 의미 |
| --- | --- |
| `mcp_upld_req.base_sha256` | AI가 실제로 편집한 기준 원본의 SHA-256. 값이 있을 때만 최신본 재적용 |
| `mcp_upld_req.fallback_name` | 자동으로 합칠 수 없을 때 생성할 별도 수정본 이름 |
| `mcp_upld_req.saved_result` | 동일 전송 재시도 시 반환할 저장 결과. 파일 저장과 같은 트랜잭션에서 확정 |

업로드 요청은 단기 데이터이고 백업에서 제외한다. 장기 버전 이력에는 기존 `doc_artcl_ver`와 `chg_hstry`를 사용한다.

## AI 작업 이력과 SVN 검토 (052~053)

| 물리명 | 의미 |
| --- | --- |
| `doc_space.history_count` | 팀별 이전 버전 보관 수 |
| `ai_job` | 팀·작업자·클라이언트·제목과 유효 시간 |
| `ai_job_file` | 작업별 파일 기준 버전과 재작업 횟수 |
| `ai_event` | 파일 변경 전후 상태, 복원 및 SVN 리비전 |
| `mcp_upld_req.conflict_id`, `conflict`, `conflict_bytes` | 전송 예약에 묶인 한시적 검토 대상과 수정본 |
| `svn_commit_review` | 승인 대상 경로와 메시지, 승인자, 처리 상태, 원격 리비전 |
| `svn_folder_policy.repository_uuid` | 커밋 시 확인한 저장소 고유 식별자 |
