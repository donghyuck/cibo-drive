import runpy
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

    def test_transient(self):
        self.check_guard([450, 440], [True, False], 1)

    def test_shortage(self):
        self.check_guard([95], [], 0, 'Insufficient')
        self.check_guard([450, 95], [True], 1, 'Insufficient')

    def test_persistent(self):
        self.check_guard([450] * 16, [True] * 16, 15, 'Sustained')


if __name__ == '__main__':
    unittest.main()
