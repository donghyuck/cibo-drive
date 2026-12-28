"""Run inside an isolated Linux cgroup with --memory=1g, without Docker socket."""
import importlib.util
from pathlib import Path
import subprocess

here = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('release', here / 'api-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
assert Path('/sys/fs/cgroup/memory.max').read_text().strip() == str(1024**3)
build = subprocess.run(['sh',here / 'build-api.sh'], capture_output=True, text=True)
assert build.returncode and ('memory-limited' in build.stderr or '2 GiB' in build.stderr)
print('1 GiB build refused')
before = release.available()
assert before >= release.ADMISSION
# Commit pages only inside this disposable cgroup, keeping 280 MiB headroom.
load = bytearray((before - 280) * 1024**2)
print('Before pressure:',before,'MiB. Under pressure:',release.available(),'MiB')
try:
    release.deploy(None)
except RuntimeError as exc:
    assert 'Insufficient memory' in str(exc)
else:
    raise AssertionError('Expected admission failure before Docker access')
del load
print('After pressure:',release.available(),'MiB')
