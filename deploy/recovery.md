# 백업·복원 및 전환 연습

복원 연습 장비에 psql과 Chrome을 설치하고 저장소 루트에서 `cargo build --release --locked --manifest-path apps/rust-api/Cargo.toml`로 Rust API를 빌드하세요. 로컬 3000번 포트가 비어 있어야 합니다.

## 백업 범위와 복원 지점

`backup.mjs`는 현재 Cibo DB의 public 스키마에서 내보낸 동일한 읽기 전용 스냅샷으로 pg_dump, 업무 테이블 지문, 복사할 객체 키 목록을 만든다. 각 저장소에서 해당 목록의 객체만 읽는다. 휴지통 원본도 복원 대상이다. 버킷 전체를 나열하거나 기존 Google Drive 자료를 검색하지 않는다.

Cibo는 업로드마다 고유한 객체 키를 만들고 이름 변경·이동·휴지통에서 객체를 덮어쓰지 않는다. 이 조건 덕분에 세션을 중단하지 않고 이 연습을 수행할 수 있다. 외부에서 원본을 덮어쓰거나 영구 삭제하는 작업이 있다면 백업이 끝날 때까지 해당 작업을 중지해야 한다.

계정과 역할, 공간 접근 부여, 공간·폴더·파일 및 변경 이력, 추출 본문·출처와 썸네일을 포함한다. 세션 및 MCP 토큰 테이블은 구조만 복원한다. 실제 서비스 전환 시에는 다시 로그인하고 MCP 토큰을 새로 발급한다. PostgreSQL 서버 전역 역할·ACL, OCI IAM, Google 설정, 환경 파일 및 키는 별도 운영 설정이다.

## 실행

준비물은 현재 커밋, 프로젝트 의존성, 실행 중인 Docker, Chrome, pg_dump/pg_restore(원본 PostgreSQL 버전을 지원하는 클라이언트), 아카이브를 저장할 사설 디렉터리다. 연습은 localhost에만 게시하는 임시 컨테이너 2개를 생성한다.

```sh
npm ci
CIBO_STATIC_EXPORT=true npm run build
mkdir -p "$HOME/.local/share/cibo-drive/backups"
archive="$HOME/.local/share/cibo-drive/backups/cibo-$(date -u +%Y%m%dT%H%M%SZ)"
node --env-file=.env scripts/recovery/backup.mjs "$archive"
node scripts/recovery/rehearse.mjs "$archive"
```

백업은 새 디렉터리에만 쓴다. 모든 객체의 크기 및 SHA-256 검사 후 마지막에 생성되는 `manifest.json`이 완료 표시다. 형식 3은 `database.dump`, `manifest.json`, `objects/<storageId>/<객체 키>`를 담는다. 원본과 이전 버전 각각의 저장소 ID·객체 키·크기·SHA-256을 검증한다. 형식 1·2는 기존 경로 `objects/<객체 키>`에서 읽고 OCI(ID 1)에 매핑한다. 소유자 전용 권한의 **암호화되지 않은** 사본이므로 별도 보관소로 반출할 때는 암호화한다. 자격증명, 아카이브, manifest를 Git에 넣지 않는다.

### 저장소 식별 도입과 호환성 확인

마이그레이션 029는 기존 OCI 연결을 ID 1로 등록한다. 기존 폴더·파일, 보관 버전, 삭제 대기 항목에 ID 1을 부여하며 원본 객체 키와 파일 ID는 유지한다. 기본 OCI 연결은 `S3_*` 설정으로 시작한다. 운영관리에서 DB 관리로 전환하면 기존 버킷과 ID를 유지하면서 버킷 위치와 암호화된 자격증명을 DB에 저장한다. API·추출 워커·백업 작업에는 같은 `CIBO_STORAGE_MASTER_KEY`를 설정한다. DB 덤프에는 암호문이 포함되며 마스터 키와 환경 설정 파일은 별도로 관리한다. 한 ID는 하나의 물리 버킷을 가리킨다.

API와 워커, 예약 백업 스크립트를 같은 변경으로 배포한다. 기존 OCI에서 첫 예약 백업을 생성하고 복원 연습을 마친 뒤 다른 저장소에 파일을 넣는다. 휴지통의 구형 백업 포함 목록은 ID 1 자료에만 적용된다. 복원 연습은 저장소별 별도 버킷에 객체를 적재하며, 삭제 대기열은 이전과 같이 스키마만 복원한다.

회귀 시험은 로컬 PostgreSQL·S3, Chrome, `age` 및 PostgreSQL 호환 클라이언트가 필요하다. 정적 웹을 빌드한 뒤 로컬 시험 서비스의 환경 파일로 `node --env-file=.env --import tsx --test apps/api/compat/storage-compat.integration.mjs`를 실행한다. 임의 이름의 DB와 버킷을 만들어 구형 두 형식 및 암호화된 예약 백업을 복원하고 종료 시 정리한다.

## macOS 정기 백업

현재처럼 DB와 객체 저장소가 다른 서버에 있을 때, 로그인된 Mac에서 **매일 오전 3시(현지 시간)**에 백업을 실행한다. 완료된 아카이브만 공개하며 새 백업이 성공한 뒤 이 작업이 만든 **14일 이상 지난 아카이브**를 정리한다. 실패하면 macOS 알림을 요청하고 시스템 로그와 작업 오류 로그에 기록한다. Mac이 꺼져 있거나 사용자가 로그아웃되어 있는 시간에는 예약 실행의 성공을 별도로 확인해야 한다.

```sh
# 저장소 루트에서 실행. node, pg_dump, age, Python 3과 프로젝트 의존성이 필요하다.
umask 077
store="$HOME/.local/share/cibo-drive/scheduled-backups"
keys="$HOME/.config/cibo-drive/recovery"
mkdir -m 700 -p "$store" "$keys"
test -f "$keys/backup.agekey" || age-keygen -o "$keys/backup.agekey"
age-keygen -y "$keys/backup.agekey" > "$keys/recipients.txt"
python3 scripts/recovery/install-macos-backup.py .env "$store" "$keys/recipients.txt"
launchctl kickstart "gui/$(id -u)/org.cibo-drive.backup"
```

이 작업은 송신 서버와 별도인 Mac에 age 암호화 사본을 보관한다. 예약 작업은 공개 수신자 키만 사용한다. 복구용 개인키와 원본 접속 설정은 아카이브에 포함되지 않는다. Mac 분실에도 복구할 수 있도록 개인키를 독립적인 보관 장소에 보관한다. 실행 결과는 저장 경로의 `logs/stdout.log`와 `logs/stderr.log`에서 확인한다. 로그 경로는 자동 보존 대상에서 제외된다.

예약 작업은 설치한 시점의 스크립트를 복사해 실행한다. 스크립트 버전을 갱신하려면 실행 중인 백업이 끝난 뒤 LaunchAgent를 내리고 해당 plist 파일을 별도 이름으로 옮긴 후 같은 설치 명령을 다시 실행한다.

복원 훈련 시 암호화 사본을 소유자만 접근 가능한 별도 디렉터리에서 풀고, 아카이브의 `manifest.json`과 원본·DB 지문을 확인한다.

```sh
archive=$(mktemp -d)
age -d -i "$keys/backup.agekey" "$store/cibo-YYYYMMDDTHHMMSSZ.tar.gz.age" | tar -xzf - -C "$archive"
node scripts/recovery/rehearse.mjs "$archive"
```

Google 재로그인과 Codex 재승인을 확인할 때는 같은 복원본을 승인된 HTTPS 주소의 격리 배포에 연결한다. Google로 다시 로그인하고 Codex에서 새 연결을 승인한 뒤, 문서 질문과 출처 링크를 확인한다. 복구 시간을 복호화 시작부터 출처 확인까지 기록한다.

## 검증과 전환

1. 복원 도구는 덤프·객체 체크섬을 확인하고 매번 새 Docker 네트워크, PostgreSQL DB, SeaweedFS 버킷을 만든다. 원본 접속 정보 없이 실행한다. 새 DB의 전용 소유 계정으로 스키마·데이터를 복원하고 객체 키를 보존해 원본을 적재한다.
2. 업무 테이블 전체 행의 정렬된 SHA-256과 건수를 대조한다. 파일 ID·이름·부모 관계·휴지통 상태·객체 키, 계정 상태·역할·공간 부여도 이 검사에 포함된다. 대상 버킷을 나열해 예상된 키만 있는지 확인하고, 모든 원본을 다시 읽어 SHA-256을 비교한다.
3. 임시 웹·API를 복원본에 연결한다. 복원된 활성 계정의 공간 권한을 사용해 새 연습용 세션을 만들고, Chrome에서 원문 링크로 파일을 내려받는다. 웹에서 새 MCP 토큰을 발급한 뒤 SDK 클라이언트가 같은 파일 ID로 메타데이터와 본문·출처 전 구간을 조회한다. 동일한 웹 세션 및 토큰으로 공간 권한 회수 시 403, 재부여 후 조회 재개도 검사한다. Google 재인증 자체는 이 연습의 대상이 아니다.
4. 성공 결과는 아카이브의 `verified.json`에 저장한다. 임시 API와 두 컨테이너·볼륨·네트워크는 종료 시 정리한다. 운영 트래픽과 운영 권한은 전환하지 않는다.
5. 실제 전환을 할 때는 승인한 파일 ID 목록과 목표 환경을 먼저 확정한다. 쓰기를 멈추고 최종 백업·대조 후 앱의 DB·S3 연결을 함께 전환한다. 결과가 다르면 신규 쓰기를 열기 전에 기존 연결로 되돌린다. 새 환경에서 쓰기를 이미 받았다면 변경분을 대조한 뒤 복귀한다. Google Drive 도입 자료가 별도로 있다면 승인 목록과 내보낼 형식으로 복사·비교할 때까지 기존 자료를 유지한다.

## 2026-11-28 서울 리전 데이터 연습 결과

- 12:14:04 KST 스냅샷. 원본은 dev-postgres-vm의 PostgreSQL 16과 OCI Object Storage, 대상은 로컬 격리 PostgreSQL 17 및 SeaweedFS.
- 파일 3개, 63,114,264바이트. OCI 재조회·백업 파일·복원된 객체·인증된 웹 다운로드 세 파일 모두 SHA-256 일치.
- 문서 항목 5개(루트 포함 폴더 2개, 파일 3개), 계정 1개, 공간 1개, 공간 부여 1개, 추출 결과 3개, 변경 이력 7개. 업무 테이블 여섯 개 지문 일치.
- 웹 다운로드 3/3, MCP 본문 및 출처 286개 구간 일치. 익명 원본 요청 401, 복원 환경에서 공간 권한 회수 후 웹 원본과 기존 MCP 연결 모두 403.

### 파일 버전 보관 도입 이후

매니페스트 v2는 현재 원본(`files`)과 보존 중인 과거 객체(`versions`)를 함께 수집합니다. 복원 도구는 v1도 읽습니다. 이전 원본의 SHA-256을 DB 기록과 대조하고, 백업 중에는 스냅샷에 포함된 객체가 삭제되지 않도록 삭제 워커와 잠금을 공유합니다. 인증·업로드 승인·휴지통 확인 및 객체 삭제 대기열은 데이터 없이 복원합니다. 예약 작업이 스크립트를 복사해 사용하는 환경에서는 새 백업 도구를 배포하세요.

### 보관 버전 복원 인수시험 (#58)

매니페스트의 `versions`에서 복원할 파일 ID와 버전 번호를 고른다. 복원 연습 계정에 해당 파일을 편집할 권한이 있어야 한다. 다음 명령은 격리 DB와 버킷에만 쓰며, 복원 전 스냅샷을 대조한 후 운영 앱과 같은 마이그레이션을 적용한다.

```sh
CIBO_REHEARSAL_VERSION_FILE="$file_id" CIBO_REHEARSAL_SOURCE_REVISION="$revision" \
  node scripts/recovery/rehearse.mjs "$archive"
```

`verified.json`의 `checks.restoredVersion`에서 원본 번호와 새 최신 번호, 웹으로 다시 받은 바이트 수와 SHA-256을 확인한다. 파일 ID를 지정하지 않으면 일반 읽기 검증을 수행한다.

## Linux 서버 예약 백업

서버의 전용 작업 컨테이너가 30초마다 관리자 일정을 확인합니다. 웹과 별도로 실행되고, 전용 볼륨 잠금으로 동시 실행을 막습니다. 기본 정책은 꺼짐입니다. 관리자 화면에서 매일 또는 매주와 한국 시각을 지정하면 저장 이후 첫 해당 시각부터 실행합니다. 서버 중단 중 지나간 일정은 최근 1회만 따라잡습니다. 예약 백업 실패는 15분 간격으로 최대 2회 더 시도합니다.

1. `deploy/backup.Dockerfile`로 대상 플랫폼의 작업 이미지를 빌드하고 배포 환경에 `BACKUP_IMAGE`를 설정합니다.
2. Compose 디렉터리에 UID 1000 소유의 비공개 `backup/settings/status`, `backup/archives` 디렉터리를 만들고 기존 age **공개 수신자 키**를 `backup/recipients.txt`에 설치합니다. 복호화 개인키는 별도로 보관합니다.
3. 기존 Compose 파일들에 `-f compose.backup.yml`을 추가해 api, web, backup을 시작합니다. 사설 DB에 DNS 매핑이나 TLS CA 마운트가 필요하면 backup 서비스에도 api와 같은 매핑과 CA를 적용합니다. API에는 백업 아카이브를 마운트하지 않습니다.
4. 활성 관리자 계정에서 **백업 관리**를 열어 일정을 저장합니다. **지금 백업**으로 시험하고 최근 성공 시각을 확인합니다. 작업 로그는 backup 컨테이너 로그에 남습니다. 비활성화는 진행 중인 백업이나 기존 사본을 지우지 않습니다.

서버 디스크에는 현재 원본·보관 버전·DB 덤프의 임시 사본과 암호화 결과를 동시에 만들 공간이 필요합니다. 성공한 아카이브만 게시하고 관리자가 설정한 보관 일수(1~365일, 기본 14일)가 지난 사본을 다음 백업 성공 후 정리합니다. 수동 백업과 예약 백업 모두 실행 시작 시 저장된 설정을 적용합니다. 일정·실행 상태는 서버별 설정 디렉터리에 보관하므로 DB 복원으로 운영 예약이 활성화되지 않습니다. 서버 외부의 백업 버킷 전송·복원 검증 및 Mac 작업 종료는 #65에서 다룹니다.

활성 관리자는 **백업 관리 → 서버에 보관된 암호화 사본**에서 사본을 선택하고 파일명을 입력해 보관 기간 전에 삭제할 수 있습니다. 서버 작업이 선택한 사본을 처리하면 목록에 결과가 표시됩니다. 마지막 사본도 선택할 수 있습니다. 삭제 범위는 서버 아카이브 디렉터리의 해당 파일 하나이며, 운영 문서·Mac 백업·OCI 볼륨 백업은 각각 별도로 보관됩니다.

### 전용 OCI 버킷에 보관하기

서울 홈 리전에 비공개 Standard 버킷을 준비한다. 이 작업은 새 아카이브마다 고유한 이름을 사용한다. 버킷 버전 지정은 꺼 둔다. 서버 인스턴스 OCID 하나만 일치하는 동적 그룹을 만들고 전용 버킷의 객체 inspect/read/create/delete 권한만 부여한다. OCI 인스턴스 인증을 사용하므로 백업 버킷 전용 장기 키를 배포할 필요가 없다. 인스턴스 인증은 VM 단위로 동작하므로 그 VM의 워크로드를 신뢰해야 한다.

백업 Compose 환경에 `CIBO_BACKUP_NAMESPACE`, `CIBO_BACKUP_BUCKET`, `CIBO_REMOTE_BUDGET_BYTES`(기본 4 GiB)를 지정한다. 예산은 백업 버킷 전체의 업로드 직전 사용량과 새 암호화 파일 크기에 적용한다. 무료 계정의 전체 사용량에는 원본 및 다른 버킷도 포함되므로 별도로 확인한다. 예산을 넘으면 기존 원격 사본을 유지하고 실패를 기록한다.

새 사본을 `server/cibo-*.tar.gz.age`로 업로드한 뒤 원격 GET 전체의 SHA-256과 바이트 수를 로컬 암호화 파일과 대조한다. 검증이 끝난 뒤에만 관리자가 지정한 보관 일수를 넘긴 같은 접두사의 원격 사본을 정리한다. 관리자 화면의 개별 사본 삭제는 로컬 사본에 적용한다. 원격 실패도 서버 백업 실패로 표시되며, 로그인 중인 활성 관리자는 웹 화면의 실패 알림에서 백업 메뉴를 열 수 있다.

복원 훈련은 최신 서버 사본을 **원격 버킷에서** 다운로드하고, 개인키가 있는 복구 장비에서 복호화해 수행한다. 예를 들어 서버의 Compose 디렉터리에서 `docker compose exec -T backup node scripts/recovery/oci/offsite.mjs download 파일명`을 SSH로 호출하고 출력 스트림을 로컬 age 복호화에 연결한다. 임시 디렉터리 권한을 0700으로 제한한다. 복구 장비에서 위의 rehearse.mjs로 격리 복원을 확인한 다음에만 Mac LaunchAgent를 해제한다.

### 운영관리 등록 이후 복원 환경의 버킷 매핑

운영관리에서 등록한 버킷 위치와 암호화된 인증 정보는 DB 덤프에 포함됩니다. 운영 위치로 재개할 때는 원래 마스터 키가 필요합니다. **별도 환경으로 복원할 때는 API·추출 워커·백업 작업을 시작하기 전에** 세 프로세스 모두에 `CIBO_STORAGE_BINDING_MODE=recovery`를 설정합니다. OCI ID 1의 `S3_*`와 다른 ID의 `CIBO_STORAGE_<ID>_S3_*`를 복원용 버킷·자격증명으로 지정합니다. Compose에서는 추가 ID의 변수를 해당 서비스의 environment 또는 전용 env_file로 전달합니다. 이 모드에서는 DB에 남아 있는 운영 버킷 인증 정보를 사용하지 않으며 매핑이 빠진 ID의 작업은 실패합니다. 운영관리 연결 변경도 중지됩니다. 빈 활성 루트 역시 복원 버킷을 준비해야 첫 업로드가 가능합니다.


## Rust 백업 워커 검증

기존 워커와 동일한 최신 DB 스키마에서만 사용한다. 이전 스키마에는 기존 내보내기 도구를 사용한다. 새 워커는 버전 3 매니페스트와 현재·이전 문서 원본을 생성하고 기존 `pg_dump`, `tar`, `age` 도구를 사용한다. 복원은 기존 복구 도구로 검증한다. DB의 테이블 목록이 내장된 범위와 다르면 백업을 중단한다.

Linux에서 Cargo와 Docker로 후보 이미지를 빌드한다. 빌드 명령은 이미지를 로컬에 저장하며 실행 중인 워커를 교체하지 않는다.

| 명령 | 용도 |
| --- | --- |
| `bash deploy/build-native-backup.sh local` | 로컬 암호화 보관 전용. Node.js가 포함되지 않는다. |
| `bash deploy/build-native-backup.sh remote` | OCI 전송용. 기존 OCI SDK와 Node.js 전송 도구를 포함한다. |

`CIBO_BACKUP_BUCKET`을 설정한 경우에는 remote 이미지를 사용한다. 두 워커를 같은 볼륨에서 동시에 실행하지 않는다. 기존 워커와 Rust 워커 모두 `/archives/.worker` 잠금을 사용한다. 스케줄과 결과는 `/settings` 아래 기존 파일 형식을 유지한다.

Mac에서는 Docker Desktop, Node.js 24, Python 3, age를 준비하고 저장소 루트에서 `bash scripts/test-mac.command --transition`을 실행한다. 이 검사는 운영 계정이나 OCI 업로드를 사용하지 않는다. 실제 서비스 전환 전에는 별도 환경에서 두 팀의 원본·버전·벡터·권한 복원과 이미지 교체·롤백 시험 결과를 확인한다.
