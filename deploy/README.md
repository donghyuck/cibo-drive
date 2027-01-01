# Cibo Drive 서버 설치와 운영

Docker Compose로 Linux 서버에 웹(Caddy), API, 문서 추출 워커를 설치한다. 파일 정보와 권한은 전용 PostgreSQL DB에 보관한다. 파일 원본은 외부 S3 호환 버킷 또는 내장 SeaweedFS에 보관한다. 웹과 API는 같은 HTTPS 도메인을 사용한다.

처음 설치할 때는 [서버와 도메인 준비](#1-서버와-도메인-준비)부터 4단계까지 진행한다. 외부 버킷을 사용한다면 4단계에서 [외부 S3 실행 명령](#https-시험-배포에서-oci-사용)을 사용한다.

로컬에서 앱을 실행하고 유휴 서버에는 원본만 보관하려면 [SeaweedFS 단독 배포](storage/README.md)를 사용한다.

## OCI Object Storage에 직접 연결

로컬 웹·API와 기존 PostgreSQL을 사용하는 경우 원본을 OCI의 비공개 Standard 버킷에 저장할 수 있다. 루트 `.env`의 `S3_ENDPOINT`에는 `https://<namespace>.compat.objectstorage.ap-seoul-1.oci.customer-oci.com`, `S3_REGION`에는 `ap-seoul-1`, `S3_BUCKET`에는 전용 버킷명을 입력한다. 앱 전용 IAM 사용자의 Customer Secret Key 쌍을 `S3_ACCESS_KEY_ID`와 `S3_SECRET_ACCESS_KEY`에 설정한다. 키 파일 권한을 600으로 제한하고, 같은 환경 파일의 OCI 키를 개발용 SeaweedFS 컨테이너에 전달하지 않는다.

저장소 연결은 `npm run infra:check`로 확인한다. `npm run test:drive`는 지정한 DB에 임시 스키마를 만들고 지정한 버킷에 시험 객체를 쓴 뒤 정리한다. API는 `npm run dev`를 다시 시작할 때 새 환경을 읽는다.

### HTTPS 시험 배포에서 OCI 사용

이미 사용 중인 OCI Object Storage의 경우 서버 배포 설정에 `S3_ENDPOINT`와 `S3_REGION`을 설정하고 다음처럼 웹·API·추출 워커를 시작한다. `SITE_DOMAIN`은 DNS를 연결하고 Google OAuth 클라이언트에 승인된 JavaScript 원본으로 등록한 실제 HTTPS 주소의 호스트명이다. 시험 데이터가 운영 DB와 섞이지 않도록 시험용 DB와 버킷을 지정한다.

```sh
docker compose -f compose.yml config --quiet
docker compose -f compose.yml up -d --wait web api extraction
docker compose -f compose.yml exec -T api node apps/api/dist/check-infra.js
```

브라우저에서 이 HTTPS 주소를 열어 Google 로그인 후 문서 공간 접근 권한을 확인한다. 시험 문서를 업로드한 뒤 **MCP 연결**의 Codex 등록 명령으로 읽기 권한을 승인한다. 질문 검색 결과의 출처를 열고, 새 Codex 세션에서도 조회되는지 확인한다. 시험 계정의 공간 권한을 제거할 때 검색과 기존 링크가 차단되는지 검사한 다음 접근을 복구한다.

### 이미 발급한 TLS 인증서 사용

DNS-01로 발급한 인증서를 사용하려면 같은 배포 디렉터리의 `compose.tls.yml`을 함께 지정한다. 서버 설정에 `TLS_CERT_FILE`(서버 인증서와 중간 인증서가 포함된 PEM), `TLS_KEY_FILE`(해당 개인키)의 절대경로를 설정한다. `SITE_DOMAIN`은 인증서를 발급한 호스트명과 일치해야 한다. 두 파일은 Caddy 컨테이너에 읽기 전용으로 연결된다.

```sh
docker compose -f compose.yml -f compose.tls.yml config --quiet
docker compose -f compose.yml -f compose.tls.yml up -d --wait web api extraction
```

갱신된 인증서와 개인키 파일을 배포한 뒤 같은 Compose 설정으로 웹 컨테이너를 다시 생성한다. 컨테이너가 새 파일을 읽고 외부 HTTPS 접속에서 새 만료일이 반환되는지 확인한다.

## 기존 DB를 사용해 로컬에서 먼저 운영하기

PostgreSQL은 기존 서버의 Cibo 전용 DB를 사용한다. 로컬 PC에서는 웹·API를 실행하고 SeaweedFS만 Docker로 띄울 수 있다. 저장소 루트의 `.env`를 준비하고, `DATABASE_URL`에는 VPN 등으로 접근할 수 있는 DB의 실제 사설 DNS 이름과 전용 계정을 입력한다. OCI 콘솔의 VM 표시 이름은 DNS 이름과 다를 수 있다. 최초 DB·역할 생성과 TLS 설정은 아래 2절을 따른다.

```sh
# 저장소 루트에서 실행. 기존 .env가 있으면 유지한다.
test -f .env || cp .env.example .env
# .env의 DATABASE_URL, Google 설정 및 S3 설정을 입력한 후
npm ci
python3 -m venv apps/api/extraction/.venv
apps/api/extraction/.venv/bin/pip install -r apps/api/extraction/requirements.txt
docker compose up -d --wait objects
npm run infra:check
npm run dev
```

이 구성에서는 계정·권한·파일 목록은 처음부터 원격 DB에 저장되고, 원본은 로컬 SeaweedFS 볼륨에 저장된다. 앱과 저장소를 OCI로 옮길 때에는 쓰기를 중지하고 DB를 백업한 후 원본을 같은 객체 키로 복사한다. 새 앱에 같은 DB와 새 S3 접속 정보를 설정하고 다운로드를 검증한 뒤 전환한다. 동일 DB에 서로 다른 원본 저장소를 사용하는 앱 두 개가 동시에 쓰지 않도록 한다.

## 1. 서버와 도메인 준비

- 유휴 서버에서 `uname -m`, `free -h`, `df -h`, `swapon --show`, `docker compose version`을 확인한다. Docker Engine과 Compose 플러그인이 필요하다. [서버 자원 설정](#서버-자원-설정)을 참고해 서비스별 상한을 정한다.
- 도메인의 A 레코드를 유휴 서버의 공인 IP에 연결한다. AAAA 레코드가 있으면 IPv6도 올바르게 연결한다. OCI 보안 규칙과 OS 방화벽에서 TCP 80·443을 허용하고, SSH는 관리자의 접속 경로로 제한한다. Caddy가 인증서 발급·갱신을 담당하므로 서버에서 외부 HTTPS로 접속할 수 있어야 한다.
- 내장 SeaweedFS를 사용한다면 파일을 저장할 볼륨을 마운트하고 재부팅 후에도 같은 경로가 되도록 설정한다. 예를 들어 `/srv/cibo-volume`이 마운트 지점이라면 `mountpoint /srv/cibo-volume && sudo install -d -m 700 /srv/cibo-volume/objects`로 데이터 디렉터리를 만든다. `.env`의 `OBJECT_DATA_DIR`에 이 절대경로를 입력한다. OS 디스크의 빈 디렉터리로 잘못 기동하지 않도록 마운트 후 Docker를 시작한다.
- Google 웹 OAuth 클라이언트의 승인된 JavaScript 원본에 실제 주소(예: `https://drive.example.org`)를 등록한다. 클라이언트 ID와 마스터 관리자의 검증된 Google `sub`를 준비한다.

## 로그인과 개인 저장소 인증

`drive.example.org`를 본인의 도메인으로 바꾼다. 서버의 `.env`에는 `SITE_DOMAIN=drive.example.org`를 넣는다. Compose가 API의 `CIBO_WEB_ORIGIN`을 `https://drive.example.org`로 설정한다. 도메인을 바꾸면 아래 등록 주소와 MCP 클라이언트의 주소도 함께 변경한다.

### Google 로그인과 최초 관리자

1. [Google Cloud에서 웹 클라이언트](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)를 만들고 승인된 JavaScript 원본에 `https://drive.example.org`를 등록한다. 클라이언트 ID를 `GOOGLE_CLIENT_ID`에 넣는다.
2. 최초 관리자 계정의 Google `sub`를 모르면 같은 클라이언트에 개발용 원본 `http://127.0.0.1:3000`도 등록한다. [로컬 실행](../README.md#로컬에서-실행하기) 환경에서만 `CIBO_MASTER_GOOGLE_SUB`를 비워 두고 관리자 본인이 로그인한다. 기본 개발 DB를 쓴다면 저장소 루트에서 이메일을 바꾸고 다음을 실행한다.

```sh
docker compose exec -T db psql -U cibo -d cibo -c \
  "SELECT oidc_subject FROM user_acnt WHERE oidc_issuer = 'https://accounts.google.com' AND user_eml_addr = 'admin@example.org';"
```

3. 본인이 방금 인증한 계정과 일치하는 한 건인지 확인한다. 조회한 `oidc_subject`를 **서버**의 `CIBO_MASTER_GOOGLE_SUB`에 넣는다. 이메일이나 OAuth 클라이언트 ID를 넣지 않는다. 배포용 Compose는 이 값이 있어야 시작된다. 개발용 원본이 더 필요 없으면 등록을 해제한다.
4. 설치 후 그 계정으로 다시 로그인해 관리자 메뉴를 확인한다. 팀 가입과 드라이브별 권한은 별도로 설정한다.

### 개인 저장소 연결 선택하기

개인 저장소를 쓰려면 `openssl rand -hex 32`로 키를 한 번 생성해 `CIBO_STORAGE_MASTER_KEY`에 저장한다. 키가 바뀌면 기존 연결 정보를 복호화할 수 없다. 서버 재설치나 복구에도 같은 키를 사용한다. 키와 클라이언트 비밀 값은 권한을 `600`으로 제한한 `.env`에 두고 별도 보안 저장소에 백업한다. Git에 올리지 않는다.

- **Google Drive**를 쓰면 Drive API를 사용 설정하고 [OAuth 동의 화면과 웹 클라이언트](https://developers.google.com/identity/protocols/oauth2/web-server)를 준비한다. 테스트 상태에서는 사용할 Google 계정을 테스트 사용자로 추가한다. 승인된 리디렉션 URI는 `https://drive.example.org/api/personal-drives/callback/google`이다. 클라이언트 ID와 비밀 값을 `CIBO_GOOGLE_DRIVE_CLIENT_ID`, `CIBO_GOOGLE_DRIVE_CLIENT_SECRET`에 넣는다. 사용 기능에 따라 `drive.readonly`, `drive.file`, `drive` 범위를 확인하고 외부 공개 전 필요한 검증을 마친다.
- **OneDrive**는 개인 Microsoft 계정용이다. [Microsoft Entra 앱 등록](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)에서 개인 계정을 지원하도록 설정하고 [웹 리디렉션 URI](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)를 `https://drive.example.org/api/personal-drives/callback`으로 지정한다. Microsoft Graph 위임 권한 `Files.ReadWrite`와 `offline_access`를 확인한다. 애플리케이션 ID와 클라이언트 암호의 **값**을 `CIBO_ONEDRIVE_CLIENT_ID`, `CIBO_ONEDRIVE_CLIENT_SECRET`에 넣고 만료 전에 갱신한다.
- 사용하지 않는 제공자의 ID와 비밀 값은 비워 둔다. 설정한 제공자는 웹의 **플러그인 → 내 연결**에서 사용자가 직접 동의하고 허용 폴더를 고른다. 콜백 오류가 나면 프로토콜·호스트명·경로·끝 슬래시까지 등록값과 대조한다.

## 서버 자원 설정

배포 디렉터리의 `.env`에서 변경할 항목만 지정한다. 기존 `.env`에 해당 항목이 없으면 아래 기본값을 사용한다. 메모리는 MiB 단위의 양의 정수만 입력한다. `512m` 대신 `512`로 쓴다.

| 서비스 | 컨테이너 상한 | 런타임 설정 | CPU 상한 |
| --- | --- | --- | --- |
| 웹 | `CIBO_WEB_MEMORY_MIB=64` | `CIBO_WEB_GO_MIB=42` | `CIBO_WEB_CPUS=0` |
| API 한 개 | `CIBO_API_MEMORY_MIB=232` | `CIBO_API_HEAP_MIB=112` | `CIBO_API_CPUS=0` |
| 문서 추출 | `CIBO_EXTRACTION_MEMORY_MIB=256` | `CIBO_EXTRACTION_HEAP_MIB=64` | `CIBO_EXTRACTION_CPUS=0` |
| 내장·단독 SeaweedFS | `CIBO_OBJECTS_MEMORY_MIB=352` | `CIBO_OBJECTS_GO_MIB=240` | `CIBO_OBJECTS_CPUS=0` |
| 선택 백업 서비스 | `CIBO_BACKUP_MEMORY_MIB=180` | `CIBO_BACKUP_HEAP_MIB=72` | `CIBO_BACKUP_CPUS=0.50` |

팀 파일 전송을 진단할 때만 `CIBO_TRANSFER_METRICS=true`로 설정합니다. API 로그에 작업 종류, 성공 여부, 소요 시간(ms), 작업 전후 프로세스 메모리(bytes)를 기록합니다. 동시에 진행된 다른 요청의 사용량도 포함됩니다. 기본값은 꺼짐입니다.

웹 팀 업로드는 API 프로세스마다 한 건씩 처리하며 최대 8건이 60초까지 대기합니다. 대기 한도를 넘기면 HTTP 503을 반환합니다. 원본을 압축 없이 전송하고 컨테이너 임시 디스크에 파일 한 건 분량의 공간을 확보하세요.

- **메모리**는 외부 DB·외부 S3 기준으로 웹·API·추출 상한 합계가 552 MiB다. 외부 S3에 백업 서비스를 더하면 732 MiB다. 외부 S3 대신 내장 저장소를 사용하면 백업 없이도 904 MiB다. 실제 사용량은 부하에 따라 달라진다. 1 GiB 서버에서는 외부 저장소를 권장한다. OS·Docker와 API 교체 중의 추가 컨테이너도 고려한다.
- **런타임**에서 `HEAP_MIB`는 Node.js의 V8 올드 스페이스 상한, `GO_MIB`는 Go의 `GOMEMLIMIT` 목표다. 파일 버퍼, 네이티브 메모리, 추출용 Python 프로세스 여유를 두고 컨테이너 상한보다 낮게 정한다.
- **CPU**는 `0`이면 별도 할당량 제한이 없고 `0.5`면 논리 CPU 절반까지 사용한다. `CIBO_EXTRACTION_CPU_SHARES=256`은 CPU 경합 시 추출 워커의 상대 가중치다.
- **적용**은 [설정 예시](../README.md#서버-사양에-맞게-조정하기)를 참고한다. 최초 설치 시 아래 4단계에서 자동 적용된다. 기존 설치는 현재 이미지 태그와 추가 Compose 파일을 유지하고 `docker compose -f compose.yml config --quiet`로 검사한 뒤 변경 서비스만 재생성한다. 예를 들어 추출 워커만 바꿨다면 작업 종료 후 `docker compose -f compose.yml up -d --no-deps --wait extraction`을 실행한다. `restart`만으로는 변경되지 않는다. `docker stats --no-stream`으로 적용 결과를 확인한다.
- **API 교체**에는 같은 버전의 `api-release.py`와 Compose 파일을 함께 사용한다. `api`와 `api-green`에 같은 설정이 적용된다. 기존에 두 슬롯을 사용하는 서버에서는 활성 슬롯을 확인하고 [교체 절차](#api-무중단-교체와-직전-이미지-복구)를 따른다. 새 설정으로 두 슬롯을 동시에 기동하지 않는다.

## 2. 기존 PostgreSQL 서버 준비

DB 관리자 권한으로 `psql`에서 전용 역할과 DB를 최초 한 번 만든다. 비밀번호는 프롬프트에서 입력한다.

```sql
CREATE ROLE cibo LOGIN;
\password cibo
CREATE DATABASE cibo OWNER cibo;
```

API는 시작할 때 이 DB에 테이블과 마이그레이션을 적용한다. 기존 M1 데이터가 있는 전용 DB라면 같은 소유 역할을 사용하고 먼저 백업한다. 다른 서비스와는 DB를 분리한다.

DB 서버가 사설 인터페이스에서 접속을 받도록 설정하고 TCP 5432는 앱 VM의 사설 IP에서만 허용한다. TLS를 구성한 PostgreSQL의 `pg_hba.conf` 예시는 다음과 같다. 주소를 실제 앱 VM의 사설 IP로 바꾸고 기존 인증 규칙과 순서를 확인한 후 구성을 다시 읽는다.

```text
hostssl  cibo  cibo  10.0.1.25/32  scram-sha-256
```

`DATABASE_URL`의 호스트명은 DB 인증서와 일치해야 하며 앱 VM에서 사설 IP로 해석되어야 한다. 비밀번호의 특수 문자는 URL 인코딩한다. 기본 예시는 `sslmode=verify-full`이다. 사설 CA라면 배포 디렉터리에 공개 CA 인증서 `db-ca.pem`과 다음 `compose.override.yaml`을 두고, URL에 `&sslrootcert=/etc/cibo/db-ca.pem`을 추가한다. 이후 모든 Compose 명령에 `-f compose.yml -f compose.override.yaml`을 사용한다.

```yaml
services:
  api:
    volumes:
      - ./db-ca.pem:/etc/cibo/db-ca.pem:ro
  api-green:
    volumes:
      - ./db-ca.pem:/etc/cibo/db-ca.pem:ro
  extraction:
    volumes:
      - ./db-ca.pem:/etc/cibo/db-ca.pem:ro
```

## 3. 최초 설치용 이미지 빌드 (개발 PC 또는 CI)

아래 3~4단계는 비어 있는 서버의 최초 설치 전용이다. 기존 1GB 운영 서버의 API 갱신은 아래 **API 무중단 교체와 직전 이미지 복구** 절차를 사용한다.

배포할 커밋을 체크아웃한 저장소 루트에서 실행한다. 대상 서버의 `uname -m`이 `x86_64`이면 `linux/amd64`, `aarch64`이면 `linux/arm64`를 지정한다. 다른 아키텍처에서 빌드하려면 해당 플랫폼을 지원하는 Buildx 빌더가 필요하다.

```sh
platform=linux/amd64
release=$(git rev-parse --short HEAD)
docker buildx build --platform "$platform" --load -f deploy/Dockerfile --target api -t "cibo-api:$release" .
docker buildx build --platform "$platform" --load -f deploy/Dockerfile --target web -t "cibo-web:$release" .
docker save "cibo-api:$release" "cibo-web:$release" | gzip > "cibo-$release.tar.gz"
ssh ubuntu@APP_HOST 'install -d -m 700 ~/cibo'
scp "cibo-$release.tar.gz" deploy/compose.yml deploy/.env.example ubuntu@APP_HOST:~/cibo/
```

`ubuntu@APP_HOST`는 실제 SSH 접속 대상으로 바꾼다. Caddy 설정과 정적 웹은 웹 이미지 안에 포함된다.

## 4. 유휴 서버에서 실행

```sh
cd ~/cibo
release=abc1234  # 전송한 이미지의 실제 커밋 태그
gzip -dc "cibo-$release.tar.gz" | docker load
test -e .env || install -m 600 .env.example .env
```

`.env`에 다음 값을 입력한다.

| 항목 | 값 |
|---|---|
| SITE_DOMAIN | 프로토콜·경로를 제외한 도메인 |
| API_IMAGE / WEB_IMAGE | 빌드한 태그 두 개. 예: `cibo-api:abc1234`, `cibo-web:abc1234` |
| DATABASE_URL | 기존 서버의 전용 DB 접속 문자열 |
| CIBO_GOOGLE_DRIVE_CLIENT_ID / CIBO_GOOGLE_DRIVE_CLIENT_SECRET | 개인 Google Drive용 웹 클라이언트 (선택) |
| CIBO_ONEDRIVE_CLIENT_ID / CIBO_ONEDRIVE_CLIENT_SECRET | 개인 OneDrive용 웹 클라이언트 (선택) |
| CIBO_STORAGE_MASTER_KEY | 연결 정보 암호화용 64자리 16진수 키 |
| S3_ENDPOINT / S3_REGION | 외부 버킷의 엔드포인트와 리전. 내장 저장소는 공란 |
| GOOGLE_CLIENT_ID / CIBO_MASTER_GOOGLE_SUB | Google 웹 클라이언트 ID와 최초 관리자 식별자 |
| S3_BUCKET | 소문자 버킷 이름. 최초 실행 때 SeaweedFS가 생성 |
| S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY | 외부 버킷은 제공자가 발급한 키를 사용한다. 내장 저장소는 각각 `openssl rand -hex 16`, `openssl rand -hex 32`로 생성 가능 |
| OBJECT_DATA_DIR | 내장 저장소에 사용할 데이터 디렉터리의 절대경로 |

아래는 내장 저장소용이다. 외부 버킷은 [웹·API·추출 워커만 시작한다](#https-시험-배포에서-oci-사용).

```sh
docker compose -f compose.yml config --quiet
docker compose -f compose.yml pull objects
docker compose -f compose.yml up -d --wait
docker compose -f compose.yml ps
docker compose -f compose.yml exec -T api node apps/api/dist/check-infra.js
```

마지막 명령에서 `PostgreSQL OK`와 `Object storage bucket OK`를 확인한다. 저장소 초기화 중이라면 잠시 뒤 다시 실행한다. 외부 브라우저에서 HTTPS 사이트를 열고 마스터 계정으로 로그인한다. 계정 관리에서 공간 접근을 부여한 뒤 폴더를 만들고 작은 TXT를 업로드한다. 다운로드한 파일이 원본과 일치하는지 확인한 다음, 설정한 최대 크기(기본 35 MiB) 파일도 한 건 시험한다.

## 5. 메모리·디스크 운영과 업데이트

`docker stats --no-stream`, `free -h`, `df -h`로 첫 업로드 전후를 비교한다. API는 업로드 본문을 메모리에 보관하므로 여러 대용량 파일이 동시에 들어오면 메모리 사용량이 증가한다. 컨테이너가 재시작되면 `docker inspect --format '{{.State.OOMKilled}} {{.RestartCount}}' "$(docker compose -f compose.yml ps -q api)"`와 해당 서비스 로그를 확인한다. 반복적으로 메모리가 부족하면 동시 사용량을 줄이거나 메모리 증설 후 상한을 조정한다. 가용 디스크와 동시 사용자 수를 확인한 후 팀 문서를 옮긴다.

기존 PostgreSQL·OCI 원본의 전체 복원 연습과 검증 결과는 [복구 가이드](recovery.md)에 있습니다.

업데이트 전 쓰기를 멈추려면 앱 서버에서 `docker compose -f compose.yml stop web api extraction objects`를 실행한다. DB 서버에서 전용 DB의 `pg_dump -Fc` 백업을 만들고, 같은 시점의 SeaweedFS 데이터 디렉터리 전체를 백업한다. 자격증명과 Caddy 인증서 볼륨도 별도로 보호한다. 사본은 서버 밖에 보관하고 별도 환경에서 DB와 원본을 함께 복원해 파일 다운로드를 확인한다.

기존 추출 기능을 별도 워커로 처음 분리하는 유지보수 작업에 한해 서버의 Compose에 `extraction` 서비스와 `CIBO_INLINE_EXTRACTION=false` 설정을 반영하고 기존 `.env`의 이미지 태그를 바꾼다. 기존 운영 설정의 저장소·백업·TLS 항목을 보존한 뒤 4단계의 기동·검증 명령을 실행한다. 기존 API에서 추출을 분리하는 첫 배포에서는 새 API가 시작된 뒤 Compose가 워커를 시작한다. 이전 Compose로 되돌릴 때는 먼저 `docker compose stop extraction`으로 새 워커를 중지한다. DB 마이그레이션이 있는 버전을 되돌릴 때는 구버전과 호환되는 DB·원본 백업 시점을 맞춘다.


### 문서 추출 워커 운영

추출 워커는 API 이미지를 재사용하고 별도 컨테이너에서 한 번에 파일 하나의 본문이나 썸네일을 처리한다. 원본은 기존 S3에서 읽고 결과는 같은 PostgreSQL에 기록한다. API는 검색·인증·임베딩을 계속 처리하며, 로컬에서 `npm run dev`로 실행하는 경우에는 API 프로세스에서 추출도 함께 실행한다.

`docker compose ps extraction`과 `docker compose logs --tail 50 extraction`으로 워커 상태를 확인한다. API가 동작 중이어도 워커가 멈춰 있으면 새 본문 추출은 대기한다. 워커를 다시 시작하면 대기 중인 파일부터 이어서 처리한다. 작업 중 프로세스가 종료되면 처리 중이던 DB 트랜잭션이 롤백되고 재시작 후 해당 대기 작업을 다시 잡는다. 기존에 실패로 기록된 파일은 관리 화면의 **색인 관리 → 재시도**에서 개별적으로 다시 등록한다.

### 문단 임베딩 운영

1GB VM은 원격 모델 서버를 호출합니다. 배포 환경의 `CIBO_EMBED_MODEL`, `CIBO_EMBED_URL`, `CIBO_EMBED_DIMENSIONS`, `CIBO_EMBED_API_KEY`를 [색인 설정](../docs/reference.md#문단-임베딩과-자동-색인)에 맞춰 지정합니다. 배포 이미지에서는 `docker compose exec api node apps/api/dist/index-jobs.js failed`로 실패 목록을 확인하고 `docker compose exec api node apps/api/dist/index-jobs.js retry <파일 UUID>`로 재시도합니다.

웹의 **색인 관리**에서는 문서 공간에 접근할 수 있는 활성 관리자가 본문 추출·분할·임베딩 상태, 완료된 문단 수와 마지막 실패 원인을 확인합니다. 실패한 파일에서 **재시도**를 선택하면 해당 단계만 대기열에 돌아갑니다. 부분 색인이 남아 있으면 완료한 문단 다음부터 진행합니다. **새로고침**으로 처리 결과를 확인합니다.

### 본문 검색의 pgvector 연산

PostgreSQL 16의 `cibo` DB에 pgvector를 설치한 경우 `CIBO_PGVECTOR=true`로 설정하고 API를 다시 생성하면 `search_passages`가 코사인 거리 연산자 `<=>`를 사용합니다. 기본값은 `false`입니다. 기존 `real[]` 임베딩을 쿼리에서 형변환하므로 재색인과 벡터 인덱스 생성은 필요하지 않습니다.

공간 전체를 검색할 때 OpenAI v3의 128차원 초과 임베딩은 앞 128차원으로 의미 후보 512개를 고르고 어휘 색인의 후보를 합칩니다. 접근 가능한 문서 안에서 후보를 선정하고 원래 차원의 벡터로 최종 순위를 계산합니다. 파일 또는 페이지·챕터 범위를 지정하면 해당 범위에서 기존 방식으로 점수를 계산합니다.

첫 배포의 마이그레이션 026은 기존 벡터에서 앞 128차원을 복사하고 검색 본문의 GIN 색인을 생성합니다. 기존 문서의 외부 임베딩을 다시 호출할 필요는 없습니다. 생성 중 색인 쓰기가 대기할 수 있어 문서 업로드가 적은 시간대에 배포하는 것이 좋습니다.

도서 비교도 `CIBO_PGVECTOR=true`이면 대표 문단의 코사인 점수를 pgvector로 계산합니다. 마이그레이션 027은 저장된 원문 구간에서 제목, 저자, 목차 검색어와 구간 수를 준비합니다. 새 추출과 원문 교체에 맞춰 갱신하며 외부 임베딩을 호출하지 않습니다.

DB 관리자 세션에서 `SELECT extversion, extnamespace::regnamespace FROM pg_extension WHERE extname='vector';`로 버전과 스키마를 확인합니다. 이 경로는 `public` 스키마에 설치된 확장을 사용합니다. 복원 대상에도 동일 버전의 확장 파일을 설치하고 DB에서 활성화한 뒤 설정을 켭니다. 설정을 끄고 API를 다시 생성하면 기존 SQL 경로를 사용합니다.

### 운영관리에서 저장소 연결

API·추출 워커·백업 작업에 동일한 `CIBO_STORAGE_MASTER_KEY`(임의의 32바이트를 64자리 hex로 인코딩)를 설정합니다. 서버에서 `openssl rand -hex 32`로 한 번 생성해 운영 비밀 저장소에 보관하고 복구 담당자에게 별도로 인계합니다. 운영관리에서 입력한 키는 이 키로 AES-256-GCM 암호화하여 DB에 보관합니다. 마스터 키가 바뀌면 기존 연결을 복호화할 수 있으므로 서비스 재시작 때 같은 값을 사용합니다. 기존 OCI는 ID 1과 기존 S3 설정을 사용합니다.

1. 활성 서비스 관리자가 **설정 → 운영관리 → 저장소 연결**에서 표시 이름, 사업자, 리전, 버킷, 접근 키를 입력합니다. OCI에는 Object Storage 네임스페이스도 입력합니다.
2. **연결 시험**은 버킷 확인, 임시 객체 쓰기, Range 읽기와 내용 대조, 삭제를 수행합니다. 버전 관리 버킷에서는 시험 객체의 해당 버전도 삭제할 권한이 필요합니다.
3. 시험을 통과하면 **루트 활성화**를 누릅니다. 공용 팀스페이스 멤버는 드라이브 왼쪽에서 저장소를 선택해 업로드합니다. 같은 사업자의 다른 버킷도 각각 등록할 수 있습니다. MCP는 `list_folder`의 `roots`에 각 폴더 ID를 반환합니다. 위치를 생략한 기존 호출은 OCI 루트를 엽니다.
4. **인증 키 교체**는 새 키로 같은 버킷을 시험한 뒤 적용합니다. 실패하면 기존 키와 파일 링크가 유지됩니다. 임베딩 키는 **색인과 사용량**에서 같은 모델·차원으로 검증한 뒤 교체합니다.

[OCI S3 호환 엔드포인트](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm) · [NAVER Cloud 리전별 엔드포인트](https://api.ncloud-docs.com/docs/storage-objectstorage)

활성 루트에서 **파일 쓰기 중지**를 선택하면 업로드·내용 교체·이전 버전을 새 현재 버전으로 복원하는 작업이 중지됩니다. 이전에 발급한 MCP 업로드 토큰은 쓰기를 재개한 뒤에도 사용할 수 없으므로 새로 예약해야 합니다. 기존 문서 열람과 버전 목록 조회는 계속 가능합니다.

### 두 저장소의 문서 비교

웹 **지식 검색**의 **문서 비교**에서 질문하면 문서마다 근거와 원문 링크를 표시합니다. **검색 저장소**에서 특정 루트로 좁힐 수 있습니다. MCP의 `compare_documents` 또는 `search_passages`에 루트의 폴더 ID를 `folderId`로 지정하면 같은 범위를 사용합니다. 전체 비교에서는 값을 생략합니다.

제안요청서와 회의록을 함께 묻는 경우 프로젝트명과 문서 유형으로 후보를 좁힙니다. 회의일은 본문 첫 구간에 `회의일: YYYY-MM-DD`처럼 명시하면 확인할 수 있습니다. 출처의 날짜가 확인되지 않으면 해당 상태를 표시합니다.

### 팀 드라이브별 권한 마이그레이션 (069)

팀 드라이브별 권한을 사용하는 요청은 PostgreSQL의 로그인 불가 제한 역할 `cibo_drive_scoped`에서 실행됩니다. 서비스 DB 계정이 역할 생성 권한을 갖지 않는 환경에서는 DBA가 마이그레이션 전 한 번만 다음 역할을 준비합니다. 실제 서비스 DB 계정 이름으로 치환하고 기존 역할이라면 속성을 확인합니다.

```sql
CREATE ROLE cibo_drive_scoped NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT cibo_drive_scoped TO <서비스_DB_계정> WITH SET TRUE;
```

애플리케이션은 자체 스키마·테이블 소유권으로 필요한 권한을 부여하고, 기존 사용자의 이전 멤버십은 유지합니다. 별도 환경 복원 시에도 이 역할을 준비하거나 복원 계정의 역할 생성 권한을 확인합니다.

## 웹 정적 파일만 교체하고 이전 버전으로 복구하기

운영 웹은 Caddy 한 개를 계속 실행한다. 빌드와 패키지 설치는 개발 PC나 CI에서 수행한다. 서버에는 검토한 정적 출력물만 전달한다. API·DB·TLS 설정이나 Caddy 이미지 자체를 변경할 때는 이 절차의 무중단 범위에 포함되지 않는다.

### 준비

- 현재 운영 이미지와 배포할 출력물의 API 호환성을 확인한다. `/config`는 기존 Compose의 영구 볼륨이어야 한다. 기존 Caddyfile과 새 파일의 HTTPS 설정, API 주소 및 사용자 지정 규칙을 대조한다.
- `free -m`의 available, Docker 통계와 여유 디스크를 확인한다. 웹과 Go 런타임 설정을 확인한다(기본 64 MiB·42 MiB). 전환 중에는 현재·직전·후보 파일과 전송본이 함께 존재할 수 있다. 호스트에 빌드 도구나 두 번째 웹 서버는 필요 없다.
- 개발 PC에서 아래와 같이 웹 이미지에서 정적 출력물을 꺼낸다. 빈 디렉터리를 사용한다. 이미지 태그와 전송 파일의 SHA-256을 배포 기록에 남긴다.

```sh
mkdir export
container=$(docker create "cibo-web:$release")
docker cp "$container:/srv/." export/
docker rm -v "$container"
tar -czf "web-$release.tar.gz" -C export .
shasum -a 256 "web-$release.tar.gz"
```

### 전환

서버에 `deploy/web-release.py`, `deploy/Caddyfile`을 같은 디렉터리로 복사한다. 신뢰하는 전송본의 체크섬을 대조하고 빈 경로에 압축을 푼다. Python 3, curl 및 로컬 Docker 실행 권한이 필요하다. 전체 저장소나 인증 파일이 포함된 경로를 지정하지 않는다.

```sh
origin=https://cibo-drive.duckdns.org
mkdir "export-$release"
tar -xzf "web-$release.tar.gz" -C "export-$release"
sudo python3 web-release.py --origin "$origin" --site "export-$release" --bootstrap
```

최초 전환 시 실행 중인 Caddy의 컨테이너 내부 관리 주소 `127.0.0.1:2019/load`로 설정을 보낸다. 추가 Caddy 프로세스를 시작하지 않고 기존 서버가 설정을 검증하고 적용한다. 관리 포트를 외부에 공개하지 않는다. 이 단계에는 Alpine 이미지의 wget이 필요하다. 기존 /srv의 복구용 사본은 Docker를 통해 호스트 임시 디렉터리에 꺼낸 뒤 체크섬을 확인하며 배치한다. 호스트에 웹 출력물 한 벌만큼 디스크 여유를 추가로 확보한다. /tmp가 메모리 파일 시스템이면 디스크 기반 전용 디렉터리를 만들고 `sudo env TMPDIR=/경로 python3 ...`로 지정한다. 일반 배포와 수동 복구에서는 이 두 단계를 건너뛴다.

메모리를 점검할 때는 배포 전후의 `memory.events`에서 max, oom, oom_kill 증가량을 확인한다. max는 메모리 한도에 걸린 횟수이며 장애 건수가 아니다. `memory.peak`는 이전 배포 기록도 포함하므로 `memory.current`와 `memory.stat`의 anon·file을 같은 시간에 기록한다. 격리 시험은 웹 컨테이너의 파일 캐시를 24MiB 채우고 동일 CPU 아키텍처에서 한도 도달 횟수가 늘지 않는지 검사한다.

기존 #248 웹의 최초 전환에만 `--bootstrap`을 쓴다. 이 옵션은 현재 컨테이너 내부의 Caddyfile을 검증·무중단 재로드하고 기존 /srv를 복구용으로 보관한다. 이후에는 옵션을 뺀다. 웹 컨테이너 재시작 시 설정이 유지된다. **기존 #248 이미지로 컨테이너를 삭제 후 재생성하면 이전 Caddyfile로 돌아간다.** 이후 계획된 인프라 교체에서는 새 Caddyfile을 포함한 이미지로 WEB_IMAGE를 지정하고 같은 /config 볼륨을 유지한다. 정적 배포 때는 compose up이나 컨테이너 교체를 실행하지 않는다.

HTML이 참조한 Next 정적 파일과 복사본 전체의 SHA-256을 확인한 뒤 /config/cibo/live 링크를 한 번에 교체한다. 홈과 대표 JS·CSS의 HTTPS 응답 바이트, 비로그인 /api/me의 401을 검사한다. 추가 검사가 필요하면 `--check /absolute/path/to/smoke-test`를 준다. 검사 프로그램은 첫 인자로 서비스 주소를 받으며 120초 내에 0으로 종료해야 한다.

### 복구 및 제한

전환 후 검사 실패 시 직전 연결을 복원하고 다시 검사한다. 수동 복구는 다음 명령을 사용한다.

```sh
sudo python3 web-release.py --origin "$origin" --rollback
```

- 성공한 두 버전을 보관한다. 수동 복구 시 두 버전이 서로 바뀐다. 일반 응답은 캐시 재검증을 요구하고 현재 버전에 없는 /_next/static/ 파일만 직전 버전에서 찾는다. 두 버전 이상 오래된 탭, 동일한 URL로 변경된 파일 및 API 호환성은 별도 확인한다.
- 전원 장애나 강제 종료로 /config/cibo/lock이 남았다면 실행 중인 배포가 없는지 확인하고 live/site와 live/previous의 대상 및 실제 홈페이지를 대조한다. 상태 확인 후 비어 있는 lock 디렉터리만 rmdir로 제거한다. 복구 후 검사도 실패하면 API·TLS 상태를 별도로 확인한다.
- 격리 시험은 로컬 DB와 오브젝트 스토리지, 새로운 apps/web/out 빌드, 서로 다른 JS를 포함한 직전 웹 이미지가 필요하다. Docker Desktop, Chrome, OpenSSL 3 및 cgroup v2 환경에서 실행한다.

```sh
CIBO_TEST_WEB_IMAGE=cibo-web:pr247-f37419c node --env-file=.env --import tsx --test apps/api/src/web-release.integration.test.ts
```

### API 무중단 교체와 직전 이미지 복구

**개발 PC 또는 CI에서만 빌드한다.** 로컬 Docker 엔진을 사용한다. 운영 서버를 가리키는 원격 Docker 컨텍스트를 사용하지 않는다. Git HEAD에 커밋된 파일만 포함하며 Linux 메모리 또는 cgroup 한도가 2 GiB 미만이면 빌드를 거부한다.

```sh
# 개발 PC 또는 CI에서 실행. 서버 CPU에 맞춰 linux/arm64 또는 linux/amd64 선택
deploy/build-api.sh linux/amd64 /tmp/cibo-api.tar
# 배포가 승인된 경우에만 전송한다. 이미지 전송과 설정 검사, 배포를 동시에 실행하지 않는다.
scp /tmp/cibo-api.tar ubuntu@APP_HOST:~/cibo/cibo-api.tar
```

운영 서버에는 소스 저장소나 빌더가 필요 없다. 배포 도구와 Caddyfile을 같은 디렉터리에 둔다.
처음에는 compose.yml과 추가 설정 파일의 api-green 서비스가 api와 동일한 DB, 인증서, 백업 설정, 저장소 및 메모리 제한을 쓰는지 격리 환경에서 확인한다. 운영 설정을 저장소 기본 파일로 덮어쓰지 않는다.
앱 시작 시 마이그레이션과 백그라운드 작업이 실행되므로 기존 API와 호환되는 스키마 변경만 허용한다. 복구는 DB나 외부 쓰기를 되돌리지 않는다.

```sh
# 운영 Compose 디렉터리. 신뢰하는 빌드 기록의 SHA-256과 sha256: 형식 이미지 ID를 각각 사용한다.
# 운영 추가 설정까지 적용한 양쪽 서비스의 구성이 같은지 검사한다.
python3 deploy/api-release.py --origin https://example.org --preflight
python3 deploy/api-release.py --origin https://example.org --archive cibo-api.tar \
  --sha256 "$ARCHIVE_SHA256" --image-id "$IMAGE_ID" --bootstrap
# 다음 배포는 --bootstrap을 뺀다. --check ./smoke 추가 시 origin을 인자로 받아 실패 시 0 이외의 값으로 종료한다.
# 이전 이미지로 복귀할 때는 배포 파일과 네트워크 다운로드가 필요 없다.
python3 deploy/api-release.py --origin https://example.org --rollback
```

- 최초 Docker 호출 전에는 가용 메모리가 328 MiB 이상이어야 한다. 두 API의 설정이 일치하는지 확인한 뒤 이미지 반입 전후와 후보 실행 전에 `max(328, API 상한 + 96)` MiB를 요구한다. 기본 상한 232 MiB이면 328 MiB, 512 MiB이면 608 MiB다. 가용량이 부족하면 배포와 수동 복구를 보류하고 기존 API를 유지한다.
- Linux 메모리 대기 지표 full avg10이 5% 이상이면 가용량과 관계없이 중단한다. 이미지 반입 시 0.25초 간격으로, 후보 준비·전환·이전 API 종료 대기 중에는 단계별로 96 MiB를 확인한다. 반입 취소 후 Docker 데몬 내부 작업이 잠시 계속될 수 있다. 메모리 안정화 전 재시도하지 않는다.
- 파일 해시와 태그 없는 단일 이미지의 구성 해시를 검증한다. Docker 저장 방식에 따라 같은 구성에 연결된 OCI 매니페스트 ID도 검증한다. 확인된 이미지 ID로 실행하고 Compose의 빌드·자동 다운로드를 금지한다. 전환 후 검사나 메모리 확인 실패 시 기존 경로를 먼저 복원하고 후보를 정지한다.
- 웹 릴리스와 동일한 잠금을 사용한다. 현재 웹 컨테이너의 설정과 인증서 마운트를 검토한 뒤 최초에만 Caddyfile을 설치한다.
- Caddy에서 후보의 /healthz와 /api/config에 직접 접속하고 라우팅을 변경한다. 외부 설정 응답이나 추가 검사 실패 시 기존 경로를 복원한다. 쓰기 요청을 재전송하지 않는다.
- 기본 15초 대기 후 이전 컨테이너에 종료 신호를 보내고 최대 90초 대기한다. 최초 전환의 구버전은 종료 처리가 없으므로 장시간 업로드가 있으면 --drain 초를 늘린다. 새 버전도 제한을 넘긴 연결은 끊길 수 있다.
- 활성 슬롯과 복구용 이미지 ID는 웹의 /config/cibo/upstream/live.caddy에 남는다. 정지 슬롯을 재사용하거나 검증된 ID로 재생성한다. 복구 이미지 태그와 /config 볼륨을 보존한다.
- API 전환은 위 명령만 사용한다. 전체 compose up, down, --remove-orphans 또는 이전 웹 이미지 재생성은 활성 슬롯을 중단할 수 있다. 웹·추출 서비스 관리 시 --no-deps로 API 자동 시작을 피한다. API_IMAGE는 추출 서비스에도 쓰이므로 별도 관리한다.
- 호스트 중단 등으로 잠금이나 두 슬롯이 남으면 웹의 설정 파일과 실제 라우팅, 양쪽 상태를 먼저 대조한다. 기존 프로세스가 종료됐는지 확인한 뒤 비활성 슬롯만 정지하고 잠금을 해제한다.

격리 시험은 CIBO_TEST_WEB에 Caddy Alpine 기반 웹 이미지, CIBO_TEST_NODE에 Node 이미지의 로컬 태그를 지정하고
`python3 deploy/tests/api-release.py`를 실행한다. 임의의 로컬 포트와 전용 Compose 프로젝트를 사용한다.

실제 1 GiB 메모리 제한으로 빌드 거부 및 배포 차단을 검증하려면 개발 PC에서 다음을 실행한다. Docker 소켓과 운영 자격증명은 연결하지 않는다.

```sh
docker run --rm --network none --memory 1g --memory-swap 1g -v "$PWD/deploy:/test:ro" --entrypoint python3 "$CIBO_TEST_NODE" /test/tests/memory.py
```

### API 전환 중 색인 시작 시점

배포 도구는 후보 컨테이너를 정지 상태로 준비한 뒤 `/app/.cibo-background-hold` 파일을 넣고 시작한다. 이전 API가 요청을 처리하는 동안 모델 설정과 검색 API는 준비하되 후보의 색인 대기열 조회, 파일 크기 보정, API 내부 추출은 대기한다. 별도 추출 워커에는 영향을 주지 않는다. 후보가 기동에 실패하거나 경로를 되돌리면 대기 상태에서 후보를 정지한다.

전환 점검과 연결 종료 대기를 마치고 이전 API의 종료가 확인되면 대기 파일을 삭제한다. 후보는 다음 확인 주기(1초)부터 작업을 한 번 시작한다. 대기 중 재시작해도 파일이 유지된다. 대기 파일을 지원하는 버전은 수동 복구할 때도 같은 절차를 따른다. 이전 배포 도구나 이 기능이 없는 구버전 바이너리에서는 지연을 보장하지 않는다.

이전 API 종료 후 배포 도구가 중단되면 웹 요청은 정상이어도 색인이 대기할 수 있다. Caddy가 가리키는 API만 실행 중이고 그 API의 준비 상태와 메모리 기준이 정상임을 먼저 확인한다. 그 컨테이너에 대기 파일이 남아 있으면 `docker exec -u 0 "$ACTIVE_ID" rm -f /app/.cibo-background-hold`로 대기를 해제하고 로그의 `Background tasks activated`를 확인한다. 두 API가 함께 실행 중이면 먼저 경로와 종료 상태를 확인한다.

개발 PC에서 다음 두 시험을 실행한다. CIBO_TEST_NODE는 이전 Cibo API 이미지, CIBO_TEST_WEB은 동일 CPU용 Caddy 기반 웹 이미지로 지정한다. 임시 PostgreSQL은 별도 내부 네트워크에서만 실행한다.

```sh
npm run build -w @cibo/api
python3 deploy/tests/api-release.py
deploy/tests/shared-memory.sh
```

첫 시험은 실제 Compose 배포 도구와 시험 API로 전환, 대기, 자동 복귀, 재사용 및 재생성 복구를 확인한다. 두 번째는 직전 이미지와 새로 컴파일한 API, Caddy, 요청 측정기를 1 GiB 한도에서 함께 실행한다. 서버별 클라이언트 ID로 응답을 구분하고 PostgreSQL의 색인 조회 시점을 검증한다. 마지막에는 해당 그룹에만 메모리 부하를 가해 기존 중단 기준을 확인한다. 호스트 Docker 데몬과 DB는 이 한도에 포함되지 않는다.
