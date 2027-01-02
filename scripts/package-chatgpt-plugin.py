"""Build the Cibo Drive remote OAuth package."""
import argparse
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
web = root / "apps/web/app"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("tag", nargs="?", help="release tag, e.g. v1.0.3")
parser.add_argument("output", type=Path, nargs="?")
parser.add_argument("--website", action="store_true", help="generate the current web download")
parser.add_argument("--output", type=Path, dest="release_output", help="package the configured plugin version at this path")
parser.add_argument('--standalone', choices=['read', 'edit'], help='build independent MCP ZIP with --output')
parser.add_argument('--public-preview', action='store_true',
                    help='build the separate directory review candidate using --output')
parser.add_argument('--marketplace', action='store_true',
                    help='build the portable desktop marketplace package using server discovery')
parser.add_argument('--desktop-local', action='store_true',
                    help='use Codex loopback OAuth for this same plugin in a local test archive')
args = parser.parse_args()
if args.marketplace and (not args.release_output or args.standalone or args.website or args.public_preview or args.desktop_local):
    parser.error('--marketplace requires its own --output')
if args.desktop_local and (not args.release_output or args.standalone or args.website or args.public_preview):
    parser.error('--desktop-local requires its own --output')
if args.public_preview and (not args.release_output or args.standalone or args.website):
    parser.error('--public-preview requires its own --output')
if args.standalone and not args.release_output:
    parser.error('--standalone requires --output')
meta = json.loads((web.parent / "src/shared/config/chatgpt-plugin.json").read_text(encoding="utf-8"))
package_version = meta.pop("packageVersion")
if args.website:
    if args.tag or args.output or args.release_output:
        parser.error("--website takes no release arguments")
    version = package_version
    args.output = root / "apps/web/public/downloads" / f"cibo-drive-{version}.zip"
elif args.release_output:
    if args.tag or args.output:
        parser.error("--output takes no positional arguments")
    version = package_version
    args.output = args.release_output
elif args.tag and args.output:
    version = args.tag.removeprefix("v")
else:
    parser.error("supply a release tag and output path, or use --website")
if not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", version, re.ASCII):
    parser.error("expected a release version such as v1.0.3 or 1.1.0-rc.1")
args.output.parent.mkdir(parents=True, exist_ok=True)
name = meta.pop("packageName")
asset = "assets/logo.png"
icon = "assets/icon.png"
manifest = {
    "name": name,
    "version": version,
    "description": meta["shortDescription"],
    "homepage": meta["websiteURL"],
    "author": {"name": meta["developerName"]},
    "skills": "./skills/",
    "interface": {**meta, "capabilities": ["문서 검색", "출처 확인", "AI 작업 폴더 파일 편집", "Google Drive와 SVN 변경 검토", "GitLab 프로젝트 조회", "개인 메일 첨부 읽기", "메일 발송 초안"],
                  "logo": "./" + asset, "composerIcon": "./" + icon,
                  "logoDark": "./" + asset, "composerIconDark": "./" + icon},
}


def build(output, mode=None):
    descriptor = manifest.copy()
    if mode:
        descriptor['name'] = 'cibo-drive-standalone-' + mode
        descriptor['mcpServers'] = './.mcp.json'
        title = 'Cibo Drive Standalone' + (' Edit' if mode == 'edit' else '')
        descriptor['interface'] = {**manifest['interface'], 'displayName': title,
                                   'capabilities': ['문서 검색', '출처 확인', 'GitLab 프로젝트 조회'] +
                                                   (['AI 작업 폴더 파일 편집'] if mode == 'edit' else []),
                                   'logo': './' + asset, 'composerIcon': './' + icon}
    scopes = ['documents:read']
    if mode == 'edit':
        scopes.extend(['documents:write', 'documents:edit'])
    origin = 'https://cibo-drive.duckdns.org/api'
    auth = {
        'type': 'oauth',
        'authorizationUrl': origin + '/oauth/authorize',
        'tokenUrl': origin + '/oauth/token',
        'client': {'mode': 'provided', 'clientId': 'cibo-chatgpt',
                   'tokenEndpointAuthMethod': 'none'},
        'baseScopes': scopes,
    }
    if not mode:
        auth.update(resource=origin + '/mcp', authorizationServerBase=origin.removesuffix('/api'), defaultScopes=['documents:read'])
    server = {'url': origin + '/mcp', 'extensions': {'com.openai': {'auth': auth}}}
    if mode:
        connection = ('.mcp.json', {'mcpServers': {'cibo-drive': server}})
    manifest_path = '.codex-plugin/plugin.json'
    if not mode:
        manifest_path = 'plugin.json'
        schema = 'https://agent-plugins.org/schemas/1.0.0/'
        listing = json.loads((root / 'plugin/public-preview.json').read_text(encoding='utf-8'))
        publication = listing['publication']
        publication['release_notes'] = f"Version {version}. {publication['release_notes']}"
        interface = {**manifest['interface'], **listing['interface']}
        descriptor = {
            '$schema': schema + 'plugin.schema.json',
            'name': name, 'version': version,
            'description': interface['shortDescription'],
            'homepage': interface['websiteURL'], 'author': manifest['author'],
            'extensions': {'com.openai': {
                'interface': interface, 'review': listing['review'],
                'publication': publication,
            }},
        }
        if not (args.public_preview or args.website or args.marketplace):
            # Reviewer examples reference fictional fixtures, not user data.
            descriptor['extensions']['com.openai'] = {'interface': manifest['interface']}
        # The local desktop parser drops servers with an extensions key.
        # Use native OAuth discovery there. Let anonymous initialization return
        # the standard 401 instead of disguising the server as connected.
        portable = {'type': 'streamable-http', 'url': server['url']}
        if not args.marketplace:
            portable.update(extensions=server['extensions'])
        connection = ('mcp.json', {
            '$schema': schema + 'mcp.schema.json',
            'mcpServers': {name: portable},
        })
    if args.desktop_local:
        # Keep the public submission and its registered HTTPS callbacks untouched.
        manifest_path = '.codex-plugin/plugin.json'
        descriptor = {**manifest, 'interface': interface, 'mcpServers': './.mcp.json'}
        connection = ('.mcp.json', {'mcpServers': {name: {
            'type': 'http', 'url': server['url'], 'scopes': scopes,
            'oauth': {'clientId': 'cibo-codex'},
        }}})
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for path, config in [(manifest_path, descriptor), connection]:
            archive.writestr(path, json.dumps(config, ensure_ascii=False, indent=2) + "\n")
        archive.write(root / "plugin" / asset, asset)
        archive.write(web / "icon.png", icon)
        for skill_name in (
            "search-knowledge", "deep-reading", "explore-knowledge", "compare-evidence",
            "search-personal-mail", "compare-mail-and-documents", "trace-history",
            "organize-knowledge", "cibo-file-work", "gitlab-project", "mybox-files",
        ):
            skill = Path("skills") / skill_name
            for relative in ("SKILL.md", "agents/openai.yaml"):
                archive.write(root / "plugin" / skill / relative, (skill / relative).as_posix())


build(args.output, args.standalone)
