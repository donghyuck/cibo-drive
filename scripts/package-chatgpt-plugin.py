"""Build a ChatGPT update ZIP for the existing registered Cibo Drive app."""
import argparse
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
web = root / "apps/web/app"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("tag", help="release tag, e.g. v1.0.3")
parser.add_argument("output", type=Path)
args = parser.parse_args()
version = args.tag.removeprefix("v")
if not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", version, re.ASCII):
    parser.error("expected a release version such as v1.0.3 or 1.1.0-rc.1")
meta = json.loads((web / "chatgpt-plugin.json").read_text(encoding="utf-8"))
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
    "interface": {**meta, "capabilities": ["문서 검색", "출처 확인"],
                  "logo": "./" + asset, "composerIcon": "./" + asset,
                  "logoDark": "./" + asset, "composerIconDark": "./" + asset},
}
with ZipFile(args.output, "w", ZIP_DEFLATED) as archive:
    for path, config in [(".codex-plugin/plugin.json", manifest),
                         (".app.json", {"apps": {name: {"id": app_id}}})]:
        archive.writestr(path, json.dumps(config, ensure_ascii=False, indent=2) + "\n")
    archive.write(root / "plugin" / asset, asset)
    skill = Path("skills/compare-evidence")
    for relative in ("SKILL.md", "agents/openai.yaml"):
        archive.write(root / "plugin" / skill / relative, (skill / relative).as_posix())
