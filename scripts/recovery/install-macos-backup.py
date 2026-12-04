#!/usr/bin/env python3
"""Install a nightly user LaunchAgent for Cibo's encrypted off-server backup."""
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

if sys.platform != "darwin" or len(sys.argv) != 4:
    raise SystemExit("Usage (macOS): install-macos-backup.py SOURCE_ENV BACKUP_DIRECTORY AGE_RECIPIENT_FILE")

source_env, backup_dir, recipients = (Path(value).expanduser().resolve() for value in sys.argv[1:])
dependencies = [shutil.which(name) for name in ("node", "pg_dump", "age")]
if not source_env.is_file() or not recipients.is_file() or not all(dependencies):
    raise SystemExit("Set up the source environment, an age recipient file, node, pg_dump and age first.")

backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
if backup_dir.stat().st_mode & 0o077:
    raise SystemExit("The backup directory must be private (chmod 700).")
label = "org.cibo-drive.backup"
agents = Path.home() / "Library/LaunchAgents"
agents.mkdir(parents=True, exist_ok=True)
plist = agents / f"{label}.plist"
domain = f"gui/{os.getuid()}"
job = f"{domain}/{label}"
if plist.exists() or subprocess.run(["launchctl", "print", job], capture_output=True).returncode == 0:
    raise SystemExit(f"An existing backup job is configured. Inspect {plist} before reinstalling.")

source_scripts = Path(__file__).resolve().parent
modules = source_scripts.parents[1] / "node_modules"
if not modules.is_dir():
    raise SystemExit("Install project dependencies with npm ci first.")
runtime = backup_dir / ".runtime"
runtime.mkdir(mode=0o700, exist_ok=True)
for name in ("run-scheduled-backup.sh", "backup.mjs", "state.mjs", "storage.mjs", "coverage.mjs"):
    shutil.copyfile(source_scripts / name, runtime / name)
    (runtime / name).chmod(0o600)
runtime_modules = runtime / "node_modules"
if not runtime_modules.exists():
    runtime_modules.symlink_to(modules, target_is_directory=True)
if runtime_modules.resolve() != modules:
    raise SystemExit("The backup runtime points to a different dependency directory.")
script = runtime / "run-scheduled-backup.sh"
path = ":".join(dict.fromkeys([str(Path(p).parent) for p in dependencies] + ["/usr/bin", "/bin"]))
logdir = backup_dir / "logs"
logdir.mkdir(mode=0o700, exist_ok=True)
for name in ("stdout.log", "stderr.log"):
    (logdir / name).touch(mode=0o600)
config = {
    "Label": label,
    "ProgramArguments": ["/bin/bash", str(script), str(source_env), str(backup_dir), str(recipients)],
    "StartCalendarInterval": {"Hour": 3, "Minute": 0},
    "EnvironmentVariables": {"PATH": path},
    "StandardOutPath": str(logdir / "stdout.log"),
    "StandardErrorPath": str(logdir / "stderr.log"),
}
fd = os.open(plist, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
with os.fdopen(fd, "wb") as output:
    plistlib.dump(config, output)
try:
    subprocess.run(["plutil", "-lint", str(plist)], check=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
except subprocess.CalledProcessError:
    plist.unlink(missing_ok=True)
    raise
print(f"Installed {job} for 03:00 local time.")
