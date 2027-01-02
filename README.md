# Cibo Drive

[![라이선스](https://img.shields.io/github/license/donghyuck/cibo-drive)](./LICENSE)
[![최신 릴리스](https://img.shields.io/github/v/release/donghyuck/cibo-drive?label=release)](https://github.com/donghyuck/cibo-drive/releases)
[![main CI](https://github.com/donghyuck/cibo-drive/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/donghyuck/cibo-drive/actions/workflows/ci.yml)

Cibo Drive는 **팀 문서를 보관하고, 질문에 답할 근거를 원문에서 찾는 웹 드라이브**입니다. 예를 들어 납품일이 바뀌었다면 파일명을 몰라도 “납품 기한”으로 관련 문단을 찾고, PDF의 해당 페이지를 열어 날짜와 예외 조건을 확인할 수 있습니다. ChatGPT나 Codex를 연결하면 같은 자료를 대화에서 비교할 수 있습니다.

[웹에서 시작하기](https://cibo-drive.duckdns.org/) · [사용 가이드](https://cibo-drive.duckdns.org/guide) · [직접 설치](#내-서버에-설치하기) · [릴리스](https://github.com/donghyuck/cibo-drive/releases)

## v1.4.0에서 달라진 점

웹 API와 MCP 요청은 독립 Rust 서버에서 처리하고 문서 추출은 별도 Rust 워커가 담당합니다. 일부 파일 형식은 이미지에 포함된 Python 도구로 읽습니다. 웹 빌드와 기존 개발 환경에는 Node.js를 사용합니다.

- **팀 드라이브 → 키워드 검색**에서 주제를 고르고 연관어로 결과를 좁힐 수 있습니다. 폴더를 선택하면 해당 범위에서 검색합니다.
- 소개, 가이드, 고객지원, 약관, 개인정보 처리방침 사이를 이동할 때 상단 메뉴 위치와 표시 언어를 유지합니다.

## 무엇을 할 수 있나요?

| 하고 싶은 일 | 시작하는 곳 |
| --- | --- |
| 팀 자료 보관 | 팀 드라이브에 파일을 올리고 구성원별 읽기·생성·수정·삭제 권한을 정합니다. 이전 버전을 확인하고 복원할 수 있습니다. |
| 본문 검색과 인용 | **지식 검색**에서 질문하고 결과를 열어 PDF 페이지, EPUB 챕터, 문서의 해당 구절을 확인합니다. |
| 개인 자료 사용 | **플러그인 → 내 연결**에서 Google Drive, OneDrive, MYBOX 등을 연결하고 사용할 폴더를 고릅니다. 팀 가입 전에도 개인 공간을 쓸 수 있습니다. |
| AI와 함께 작업 | 허용한 문서를 비교하고, 쓰기를 허용한 작업 폴더에 수정본을 저장하거나 연결한 메일 계정에서 발송 전 검토할 초안을 만듭니다. |

팀 파일의 원본은 비공개 S3 호환 저장소에, 파일 정보와 권한은 PostgreSQL에 보관합니다. 개인 저장소를 연결해도 파일이 자동으로 팀에 공유되지는 않습니다.

## 첫 문서 검색하기

1. [Cibo Drive](https://cibo-drive.duckdns.org/)에 Google 계정으로 로그인합니다. 팀 자료를 사용하려면 초대를 수락하고 권한이 있는 드라이브를 선택합니다.
2. 쓰기 권한이 있는 폴더에 텍스트가 들어 있는 PDF나 TXT를 올립니다. 예를 들어 `회의록.txt`에 “시범 운영은 3월 4일부터 3월 15일까지다.”를 적어 올려 보세요.
3. **드라이브 → 키워드 검색**에서 “시범 운영”을 찾습니다. 임베딩 모델을 설정한 서버에서는 처리 상태가 **질문 가능**으로 바뀐 뒤 **지식 검색**에서 “시범 운영 기간은 언제인가요?”라고 질문할 수도 있습니다.
4. 검색 결과의 출처를 열어 날짜가 적힌 원문을 확인합니다. 결과가 없으면 드라이브 읽기 권한과 **설정 → RAG 색인**의 처리 상태를 확인하세요.

## ChatGPT와 Codex에서 사용하기

웹만 사용할 때는 플러그인이 필요하지 않습니다. AI 클라이언트에서는 **MCP 서버**를 연결해 로그인한 사용자의 권한으로 문서를 조회합니다.

- **ChatGPT**에서 [연결 가이드](https://cibo-drive.duckdns.org/guide#connect)를 따라 원격 MCP 서버를 등록합니다. 전송 방식은 Streamable HTTP, 인증은 OAuth입니다. 제공 중인 서버 주소는 `https://cibo-drive.duckdns.org/api/mcp`입니다.
- **Codex CLI**에서는 아래 명령으로 등록한 뒤 브라우저에서 접근할 계정과 권한을 확인합니다.

```sh
codex mcp add cibo-drive-oauth --url https://cibo-drive.duckdns.org/api/mcp --oauth-client-id cibo-codex
```

새 대화에서 Cibo Drive를 선택하고 다음처럼 요청하세요.

> 내가 읽을 수 있는 팀 드라이브 이름만 알려 줘.

> 회의록과 수정 계획서에서 시범 운영 기간이 어떻게 달라졌는지 비교해 줘. 문서별 출처 링크와 해당 구절을 함께 보여 줘.

[플러그인 ZIP](https://github.com/donghyuck/cibo-drive/releases/latest/download/cibo-drive-chatgpt.zip)과 [마켓플레이스 패키지](https://github.com/donghyuck/cibo-drive-marketplace)는 제공 중인 서버를 가리킵니다. 설치 후 도구가 보이지 않으면 MCP 연결과 OAuth 승인을 확인하세요. **직접 설치한 서버**를 쓰려면 위 주소를 본인의 `https://도메인/api/mcp`로 바꿔 등록하세요. 기존 ZIP의 접속 주소는 서버 설정을 바꿔도 바뀌지 않습니다.

## 내 서버에 설치하기

### 도메인과 로그인 설정

현재 서비스는 Google 로그인과 Google Drive·Microsoft OneDrive 연결에 `cibo-drive.duckdns.org`를 사용합니다. 브라우저에서 로그인을 시작한 사이트와 인증 후 돌아올 주소를 각 제공자에 등록하기 위해서입니다. 직접 운영할 때는 본인이 관리하는 도메인과 OAuth 앱을 사용하세요. 아래 예시의 `drive.example.org`를 실제 도메인으로 바꿉니다.

| 기능 | 등록할 주소 | 서버 설정 |
| --- | --- | --- |
| Google 로그인 · 필수 | 승인된 JavaScript 원본 `https://drive.example.org` | `GOOGLE_CLIENT_ID`, 최초 관리자의 `CIBO_MASTER_GOOGLE_SUB` |
| Google Drive · 선택 | 리디렉션 URI `https://drive.example.org/api/personal-drives/callback/google` | `CIBO_GOOGLE_DRIVE_CLIENT_ID`, `CIBO_GOOGLE_DRIVE_CLIENT_SECRET` |
| 개인 OneDrive · 선택 | 웹 리디렉션 URI `https://drive.example.org/api/personal-drives/callback` | `CIBO_ONEDRIVE_CLIENT_ID`, `CIBO_ONEDRIVE_CLIENT_SECRET` |

1. DNS를 서버에 연결하고 HTTPS를 준비합니다. 배포용 `.env`에 `SITE_DOMAIN=drive.example.org`처럼 호스트명만 입력하면 Compose가 `CIBO_WEB_ORIGIN`을 구성합니다.
2. [Google 로그인 설정](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)에서 웹 클라이언트를 만듭니다. Drive도 쓴다면 Drive API를 활성화하고 [동의 화면과 별도 웹 클라이언트](https://developers.google.com/identity/protocols/oauth2/web-server)를 설정합니다.
3. OneDrive를 쓴다면 [Microsoft Entra](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)에 개인 Microsoft 계정을 지원하는 앱을 등록합니다. 플랫폼은 **웹**으로 지정하고 Microsoft Graph 위임 권한 `Files.ReadWrite`와 `offline_access`를 확인합니다.
4. 로그인 원본과 리디렉션 URI를 구분하세요. 콜백은 표의 경로와 끝 슬래시 유무까지 일치해야 합니다. 관리자 식별자 확인, 연결 암호화 키 생성, 테스트 사용자 설정은 [인증 설정 안내](deploy/README.md#로그인과-개인-저장소-인증)를 따르세요.

### 최초 설치와 저장소 확인 (Node.js)

1. Docker Compose가 설치된 Linux 서버, 전용 PostgreSQL DB, 비공개 S3 호환 버킷을 준비합니다. 외부 버킷이 없으면 함께 제공되는 SeaweedFS를 사용할 수 있습니다.
2. [설치 안내](deploy/README.md)에 따라 빌드 PC에서 웹·API 이미지를 만들고 서버에 전송합니다. 배포 디렉터리에서 [설정 예시](deploy/.env.example)를 `.env`로 복사하고 이미지 태그, DB, 저장소, 인증 정보를 입력합니다.
3. 외부 S3를 사용하는 **최초 설치**라면 서버의 배포 디렉터리에서 다음을 실행합니다. [내장 저장소 사용 시](deploy/README.md#4-유휴-서버에서-실행)에는 데이터 디렉터리를 먼저 준비하고 `objects`도 시작합니다.

```sh
docker compose -f compose.yml config --quiet
docker compose -f compose.yml up -d --wait web api extraction
docker compose -f compose.yml exec -T api node apps/api/dist/check-infra.js
```

`PostgreSQL OK`와 `Object storage bucket OK`를 확인하고 관리자 계정으로 로그인합니다. 팀과 드라이브 권한을 설정한 뒤 작은 파일로 업로드, 검색, 원문 열기를 시험합니다. 개인 저장소는 **내 연결**에서 계정별 동의와 폴더 선택까지 마쳐야 합니다.

질문으로 문단을 찾으려면 [임베딩 설정](docs/reference.md#문단-임베딩과-자동-색인)에서 모델과 API 주소, 차원 수, 필요한 경우 API 키를 지정합니다. 외부 모델을 사용하면 색인할 문단과 검색 질문이 해당 제공자에게 전송됩니다.

### 독립 Rust 서버 사용하기

위 절차로 DB 초기화와 저장소 연결을 마친 후 전환합니다. 기존 서버라면 먼저 DB와 설정을 백업하고 복구할 이미지 태그를 기록하세요. Rust 서버는 HTTPS 원본과 인증서 및 호스트 이름을 검증하는 PostgreSQL 연결(`sslmode=verify-full`)이 필요합니다.

서버와 CPU 아키텍처가 같은 Linux 빌드 환경에서 최신 안정 Rust와 Docker를 준비하고 저장소 루트에서 실행합니다.

```sh
cargo build --manifest-path apps/rust-api/Cargo.toml --release --locked
GITHUB_SHA=$(git rev-parse HEAD) sh deploy/build-standalone.sh cibo-standalone:1.4.0
docker save -o standalone.tar cibo-standalone:1.4.0
```

서버로 이미지 파일과 [Rust Compose 설정](deploy/compose.rust.yml)을 전송합니다. 기존 `compose.yml`과 같은 디렉터리에서 `docker load -i standalone.tar`를 실행한 후 `.env`의 두 이미지 값을 지정합니다.

```dotenv
API_IMAGE=cibo-standalone:1.4.0
CIBO_EXTRACTION_IMAGE=cibo-standalone:1.4.0
```

다음은 단일 API 구성에서 서비스 중단이 가능한 경우의 예입니다. 기존에 추가 Compose 파일을 사용한다면 해당 파일도 유지하고 Rust 설정을 마지막에 적용하세요.

```sh
docker compose -f compose.yml -f compose.rust.yml config --quiet
docker compose -f compose.yml -f compose.rust.yml up -d --wait api extraction
docker compose -f compose.yml -f compose.rust.yml exec -T api cibo-rust-api --healthcheck
```

API는 `--serve`, 워커는 `--extract`로 실행됩니다. 이후에도 두 Compose 파일을 함께 사용하세요. 로그인 후 작은 파일을 올려 추출, 키워드 검색, 원문 열기를 확인합니다. [격리 환경 검증 방법](apps/rust-api/README.md)도 참고하세요.

### 서버 사양에 맞게 조정하기

기본값은 1 vCPU·1 GiB 서버에서 외부 DB와 외부 S3를 쓰는 구성을 고려했습니다. 웹 64 MiB, API 232 MiB, 문서 추출 256 MiB로 세 컨테이너 상한의 합은 **552 MiB**입니다. OS와 Docker, 배포 중 함께 실행되는 API에 쓸 여유 메모리도 남겨 두세요.

예를 들어 메모리가 충분한 2 vCPU 서버에서 API와 추출 워커에 더 많은 자원을 배정하려면 배포 디렉터리의 `.env`에서 다음 값만 변경합니다. 이미지 재빌드는 필요 없습니다.

```dotenv
CIBO_API_MEMORY_MIB=512
CIBO_API_CPUS=1.5
CIBO_EXTRACTION_MEMORY_MIB=384
CIBO_EXTRACTION_CPUS=0.75
```

[서비스별 기본값과 변경 방법](deploy/README.md#서버-자원-설정)에서 웹, 저장소, 백업 설정과 기존 서비스 적용 절차를 확인하세요.

## 로컬에서 Rust API 검사하기

Rust API 단위 테스트에는 Node.js나 Docker가 필요하지 않습니다. 최신 안정 Rust와 rustfmt를 준비하고 저장소 루트에서 실행하세요.

```sh
bash scripts/test-mac.command --native
```

Mac에 Rust가 없다면 Docker Desktop을 실행하고 저장소 루트에서 `bash scripts/test-mac.command --rust-only`를 실행하세요. 이 검사에도 Node.js가 필요하지 않습니다.

웹은 Next.js를 사용합니다. 웹 빌드, 기존 API와의 비교, 기존 설치 절차의 DB 초기화 및 백업·복구 도구에는 아직 Node.js 24가 필요합니다. `--rust`는 Docker 안에서 Rust를 빌드하고 Node.js로 WebAssembly 결과까지 검사합니다.

### 전환 전 DB 복원과 백업 일정 비교

Mac에서 Docker Desktop, Python 3, Node.js 24를 준비하고 `bash scripts/test-mac.command --transition`을 실행하세요. 컨테이너 내부에서 PostgreSQL을 시작하고 기존 SQL 파일을 사용하는 `scripts/migrate.psql`로 신규 설치, 반복 실행, 초기 버전 업그레이드, 덤프 복원, 충돌 중단을 검사합니다. 신규 DB와 복원한 DB에서 Rust API의 상태와 미인증 요청 거부를 확인한 뒤 임시 DB를 삭제합니다. DB 포트는 호스트에 공개하지 않습니다. 별도로 실행되는 Node.js API 단위 테스트는 로컬 루프백 포트를 사용합니다.

DB 이전·복원만 확인하려면 Docker Desktop에서 `bash scripts/check-migrations.sh`를 실행하세요. 이 검사는 Node.js 없이 실행됩니다.

백업 일정 판단은 기존 Node.js 워커와 모의 시간으로 대조합니다. 별도의 복원 시험에서는 임시 DB와 모의 저장소에 만든 문서 및 이전 버전을 Rust로 백업하고, 일회용 키로 암호화한 뒤 복호화하여 기존 복구 도구로 검사합니다. 이 시험에는 `age`와 `age-keygen`이 필요합니다. 시험용 컨테이너와 파일은 종료 시 정리합니다.

[독립 백업 워커 후보](deploy/recovery.md#rust-백업-워커-검증)는 로컬 보관용과 OCI 전송용으로 나뉩니다. 기본 배포에는 기존 워커가 유지됩니다.

### 로컬 DB로 Rust 시작 검사하기

아래 개발 환경 준비 후 기본 Compose DB가 실행 중일 때 다음 명령을 사용합니다. 검사 프로그램은 저장소의 `.env.example`에 지정된 로컬 DB에 임시 스키마를 만들고 마이그레이션을 두 번 실행합니다. Rust 서버를 임시 포트에서 실행해 상태와 미인증 요청 거부를 확인한 뒤 서버와 스키마를 정리합니다.

```sh
npm ci
docker compose up -d --wait
cargo build --release --locked --manifest-path apps/rust-api/Cargo.toml
npm run test:rust
node scripts/load/surface.mjs --application
```

이 검사에는 Rust, psql, Python 3, Node.js 24와 Docker Compose가 필요합니다. Node.js는 검사 도구를 실행하며 서버는 Rust만 사용합니다. `test:rust`는 임시 계정으로 OAuth와 MCP 호출도 검사합니다. 마지막 명령은 저장된 HTTP 계약과 Rust의 경로 및 메서드 선언을 비교합니다. CI에서는 `apps/api/compat`의 기존 Node.js 비교 검사도 실행합니다. 권한과 응답, 교체 및 복구는 별도 CI에서 검사합니다.

### 웹과 비교용 Node.js API 실행하기

Git, Node.js 24, npm, Python 3.10 이상, Docker Compose를 준비합니다. 이미 저장소를 내려받았다면 저장소 루트에서 `npm ci`부터 실행합니다.

```sh
git clone https://github.com/donghyuck/cibo-drive.git
cd cibo-drive
npm ci
python3 -m venv apps/api/extraction/.venv
apps/api/extraction/.venv/bin/pip install -r apps/api/extraction/requirements.txt
test -f .env || cp .env.example .env
```

로컬 `.env`의 `CIBO_WEB_ORIGIN`과 Google 로그인 원본을 `http://127.0.0.1:3000`으로 맞추고 `GOOGLE_CLIENT_ID`를 입력하세요. 로컬용 DB·저장소 계정은 개발 전용입니다.

```sh
docker compose up -d --wait
npm run infra:check
npm run dev
```

[로컬 웹](http://127.0.0.1:3000) · [API 상태](http://127.0.0.1:4000/healthz) · [상세 기능과 테스트](docs/reference.md) · [백업과 복원](deploy/recovery.md) · [AGPL-3.0](LICENSE)
