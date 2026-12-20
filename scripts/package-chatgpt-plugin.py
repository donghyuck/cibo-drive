"""Build a ChatGPT update ZIP for the existing registered Cibo Drive app."""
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
args = parser.parse_args()
meta = json.loads((web / "chatgpt-plugin.json").read_text(encoding="utf-8"))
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
name, app_id = meta.pop("packageName"), meta.pop("appId")
asset = "assets/logo.png"
manifest = {
    "name": name,
    "version": version,
    "description": meta["shortDescription"],
    "homepage": meta["websiteURL"],
    "author": {"name": meta["developerName"]},
    "apps": "./.app.json",
    "skills": "./skills/",
    "interface": {**meta, "capabilities": ["문서 검색", "출처 확인", "AI 작업 폴더 파일 편집", "Google Drive와 SVN 변경 검토", "GitLab 프로젝트 조회", "개인 메일 첨부 읽기", "메일 발송 초안"],
                  "logo": "./" + asset, "composerIcon": "./" + asset,
                  "logoDark": "./" + asset, "composerIconDark": "./" + asset},
}
with ZipFile(args.output, "w", ZIP_DEFLATED) as archive:
    for path, config in [(".codex-plugin/plugin.json", manifest),
                         (".app.json", {"apps": {name: {"id": app_id}}})]:
        archive.writestr(path, json.dumps(config, ensure_ascii=False, indent=2) + "\n")
    archive.write(root / "plugin" / asset, asset)
    for name in (
        "search-knowledge", "deep-reading", "explore-knowledge", "compare-evidence",
        "search-personal-mail", "compare-mail-and-documents", "trace-history",
        "organize-knowledge", "cibo-file-work", "gitlab-project", "mybox-files",
    ):
        skill = Path("skills") / name
        for relative in ("SKILL.md", "agents/openai.yaml"):
            archive.write(root / "plugin" / skill / relative, (skill / relative).as_posix())
