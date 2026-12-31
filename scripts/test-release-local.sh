#!/bin/bash
# macOS / Docker Desktop. Run against an isolated copy of the working tree.
set -euo pipefail
if [[ ${1:-} != --isolated ]]; then
  run_dir=$(mktemp -d /tmp/cibo-local-test.XXXXXXXX)
  # Bash reads the script incrementally. Keep the runner as stable as its inputs.
  cp "$0" "$run_dir/runner.sh"
  cd "$(dirname "$0")/.."
  env -i HOME="$HOME" PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" \
    LANG=en_US.UTF-8 TMPDIR=/tmp DOCKER_CONTEXT=desktop-linux \
    CIBO_TEST_WEB="${CIBO_TEST_WEB:-}" CIBO_TEST_NODE="${CIBO_TEST_NODE:-}" \
    /bin/bash "$run_dir/runner.sh" --isolated "$run_dir" "$@" 2>&1 | tee "$run_dir/test.log"
  exit 0
fi
run_dir=$2
shift 2
[[ $run_dir =~ ^/tmp/cibo-local-test\.[a-zA-Z0-9]{8}$ && -d $run_dir && ! -e $run_dir/work ]]
[[ $0 == "$run_dir/runner.sh" && -f apps/api/package.json && -f compose.yml ]]
source_dir=$PWD
umask 077
work="$run_dir/work"
project="cibo-check-$(basename "$run_dir" | tr '[:upper:]' '[:lower:]' | cut -d. -f2)"
started=no
compose() { docker compose -p "$project" -f "$work/compose.yml" --env-file "$work/.env" "$@"; }
cleanup() {
  result=$?
  trap - EXIT
  if [[ $started == yes ]]; then
    compose down -v || result=1
  fi
  cd "$source_dir"
  rm -rf "$work"
  echo "RESULT=$result  $run_dir/test.log"
  exit "$result"
}
trap cleanup EXIT
echo "Log: $run_dir/test.log"
git rev-parse HEAD
for binary in "$(command -v node || true)" /opt/homebrew/opt/node@24/bin/node "$HOME"/.npm/_npx/*/node_modules/node/bin/node; do
  if [[ -x "$binary" && $("$binary" -v) == v24.* ]]; then
    export PATH="$(dirname "$binary"):$PATH"
    break
  fi
done
node -v
[[ $(node -v) == v24.* ]] || { echo 'Node 24 required'; exit 1; }
for binary in docker npm python3 svnadmin svnmucc svnserve svnlook svn openssl; do command -v "$binary"; done
for venv in "$source_dir"/{.,../..}/apps/api/extraction/.venv; do
  if [[ -x "$venv/bin/python" ]]; then break; fi
done
[[ -x "$venv/bin/python" ]] || { echo 'Missing extraction virtualenv'; exit 1; }
mkdir "$work"
git ls-files -co --exclude-standard -z -- . ':!preview-029' |
  rsync -a --from0 --files-from=- ./ "$work/"
cd "$work"
ln -s "$venv" apps/api/extraction/.venv
export CIBO_EXTRACT_PYTHON="$work/apps/api/extraction/.venv/bin/python"
export PYTHONDONTWRITEBYTECODE=1 NEXT_TELEMETRY_DISABLED=1 CIBO_STATIC_EXPORT=true CIBO_SELF_CHECK=no
cp .env.example .env
# Publish only on loopback and let Docker allocate unused ports.
sed -i '' -e 's/127.0.0.1:54329:5432/127.0.0.1::5432/' \
  -e 's/127.0.0.1:8333:8333/127.0.0.1::8333/' compose.yml
compose config -q
if [[ ${1:-} == --prepare-only ]]; then
  echo 'Preparation only. No tests run.'
  exit 0
fi
docker version --format '{{.Server.Version}}'
node -e "const s=require('net').createServer(); s.listen(0,'127.0.0.1',()=>s.close())"
npm ci --prefer-offline --ignore-scripts --no-audit --no-fund
npm ci --prefix scripts/recovery/oci --prefer-offline --ignore-scripts --no-audit --no-fund
if [[ ${1:-} == --web-mcp-and-release || ${1:-} == --web-mcp-only ]]; then
  echo "Targeted run: $1"
  npm run build
else
  npm run test:checks
fi
started=yes
compose up -d --wait
db=$(compose port db 5432)
s3=$(compose port objects 8333)
[[ $db =~ ^127\.0\.0\.1:[0-9]+$ && $s3 =~ ^127\.0\.0\.1:[0-9]+$ ]]
sed -i '' -e "s/127.0.0.1:54329/$db/" -e "s/127.0.0.1:8333/$s3/" .env
for attempt in {1..20}; do
  if npm run infra:check; then break; fi
  [[ $attempt -lt 20 ]] || exit 1
  sleep 2
done
# Collect independent failures in one run. Never promote a partial result.
failed=()
check_stage() {
  local label=$1
  shift
  echo "START $label"
  if "$@"; then
    echo "PASS $label"
  else
    echo "FAIL $label"
    failed+=("$label")
  fi
}
if [[ ${1:-} == --web-mcp-only ]]; then
  node --env-file=.env --import tsx --test apps/api/src/web-mcp.acceptance.test.ts
  echo 'Web/MCP acceptance passed. No deployment tests requested.'
  exit 0
elif [[ ${1:-} == --web-mcp-and-release ]]; then
  check_stage web-mcp node --env-file=.env --import tsx --test apps/api/src/web-mcp.acceptance.test.ts
else
  check_stage integration npm run test:integration
fi

# Use existing Cibo images only. The web bootstrap test needs an older build.
images=$(docker image ls --format '{{.Repository}}:{{.Tag}}')
echo "$images" | grep -E '^cibo-(api|web):' || true
if [[ -z $CIBO_TEST_WEB ]]; then
  CIBO_TEST_WEB=$(echo "$images" | awk '/^cibo-web:[[:alnum:]_]/ && !web {web=$0}
    /^cibo-web:pr247-f37419c$/ {web=$0} END {print web}')
fi
if [[ -z $CIBO_TEST_NODE ]]; then
  CIBO_TEST_NODE=$(echo "$images" | awk '/^cibo-api:[[:alnum:]_]/ && !api {api=$0} END {print api}')
fi
export CIBO_TEST_WEB CIBO_TEST_NODE
echo "Web=$CIBO_TEST_WEB API=$CIBO_TEST_NODE"
web_ready=no
if [[ -n $CIBO_TEST_WEB ]] && docker image inspect "$CIBO_TEST_WEB" --format '{{.Id}}'; then
  web_ready=yes
  check_stage web-release env CIBO_TEST_WEB_IMAGE="$CIBO_TEST_WEB" npm run test:web-release
else
  failed+=("missing-web-image")
fi
if [[ -n $CIBO_TEST_NODE ]] && docker image inspect "$CIBO_TEST_NODE" --format '{{.Id}}'; then
  if [[ $web_ready == yes ]]; then
    check_stage api-release python3 deploy/tests/api-release.py
    check_stage shared-memory sh deploy/tests/shared-memory.sh
  fi
  check_stage memory docker run --rm --network none --memory 1g --memory-swap 1g \
    -v "$PWD/deploy:/test:ro" --entrypoint python3 "$CIBO_TEST_NODE" /test/tests/memory.py
else
  failed+=("missing-api-image")
fi
if (( ${#failed[@]} )); then
  echo "Failed or blocked: ${failed[*]}"
  exit 1
fi
if [[ ${1:-} == --web-mcp-and-release ]]; then
  echo 'Targeted web/MCP acceptance and release tests passed'
else
  echo 'All local release tests passed'
fi
