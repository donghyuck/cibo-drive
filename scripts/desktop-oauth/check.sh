#!/bin/bash
# Requires the Rust release binary, psql, Compose stack and free port 3000. Uses only a temporary local account and loopback.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cli=${CIBO_TEST_CLI:-/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex}
CODEX_HOME=$(mktemp -d)
export CODEX_HOME
cd "$CODEX_HOME"
trap 'if test -n "${pid:-}"; then kill "$pid" || true; fi; rm -rf -- "$CODEX_HOME"' EXIT
printf '%s\n' 'mcp_oauth_credentials_store = "file"' >config.toml
mkdir -p market/.agents/plugins market/plugins/cibo-drive
python3 "$here/../package-chatgpt-plugin.py" --marketplace --output candidate.zip
unzip -q candidate.zip -d market/plugins/cibo-drive
cat > market/.agents/plugins/marketplace.json <<'JSON'
{
  "name": "cibo-github",
  "interface": {"displayName":"Cibo GitHub"},
  "plugins": [{
    "name":"cibo-drive",
    "source":{"source":"local","path":"./plugins/cibo-drive"},
    "policy":{"installation":"AVAILABLE","authentication":"ON_INSTALL"},
    "category":"Productivity"
  }]
}
JSON
export ATLAS_LOCAL=$(openssl rand -hex 22)
node "$here/server.mjs" "$CODEX_HOME/local-origin" &
pid=$!
for i in {1..150}; do test -s local-origin && break; sleep .2; done
node "$here/boundaries.mjs"
python3 - <<'PY'
import pathlib,json
p=pathlib.Path('market/plugins/cibo-drive/mcp.json')
d=json.loads(p.read_text())
server=d['mcpServers']['cibo-drive']
origin='https://cibo-drive.duckdns.org'
local=pathlib.Path('local-origin').read_text().strip()
assert server=={'type':'streamable-http','url':origin+'/api/mcp'}
server['url']=local+'/api/mcp'
p.write_text(json.dumps(d))
PY
"$cli" plugin marketplace add "$PWD/market"
"$cli" plugin add cibo-drive@cibo-github
cp "$here/consent.mjs" .
python3 "$here/probe.py"
