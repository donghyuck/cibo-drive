import runpy
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class ReleasePressureTest(unittest.TestCase):
    def check_guard(self, free, pressure, waits, error=None):
        guard = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'api-release.py'))['guard']
        clock = Mock()
        with patch.dict(guard.__globals__, free_memory=Mock(side_effect=free),
                        memory_pressure=Mock(side_effect=pressure), time=clock):
            if error:
                with self.assertRaisesRegex(RuntimeError, error):
                    guard(96)
            else:
                guard(96)
        self.assertEqual(clock.sleep.call_count, waits)

    def test_feed(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'api-release.py'))['feed_image']
        data = b'a' * (1024**2 + 23)
        with tempfile.TemporaryFile() as source, tempfile.TemporaryFile() as result, \
                patch.dict(feed.__globals__, available=lambda: 500):
            source.write(data)
            source.seek(0)
            with subprocess.Popen(['cat'], stdin=subprocess.PIPE, stdout=result) as proc:
                feed(source, proc.stdin, time.monotonic() + 10)
                self.assertEqual(proc.wait(timeout=5), 0)
            result.seek(0)
            self.assertEqual(result.read(), data)
            source.seek(0)
            with subprocess.Popen(['cat'], stdin=subprocess.PIPE, stdout=result) as proc:
                with self.assertRaisesRegex(RuntimeError, 'timed out'):
                    feed(source, proc.stdin, 0)

    def test_transient(self):
        self.check_guard([450, 440], [True, False], 1)

    def test_shortage(self):
        self.check_guard([95], [], 0, 'Insufficient')
        self.check_guard([450, 95], [True], 1, 'Insufficient')

    def test_persistent(self):
        self.check_guard([450] * 16, [True] * 16, 15, 'Sustained')


if __name__ == '__main__':
    unittest.main()
