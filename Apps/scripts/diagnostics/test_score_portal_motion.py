import unittest

import numpy as np

from scorePortalMotion import SlowDrift


class SlowDriftTest(unittest.TestCase):
    def test_small_adjacent_differences_accumulate(self):
        drift = SlowDrift()
        ao = np.full((12, 12), 100, dtype=np.float32)
        lum = ao.copy()
        for frame in range(31):
            drift.add(frame * 17, ao, lum)
            ao[:6] += 1
        self.assertEqual(drift.samples, [30.0])

    def test_changed_geometry_or_missing_half_second_does_not_score(self):
        drift = SlowDrift()
        v = np.ones((12, 12), dtype=np.float32)
        for t, a, g in [(0, 10, 0), (510, 20, 8), (600, 80, 8), (1600, 50, 8), (2101, 50, 8)]:
            drift.add(t, a * v, g * v)
        self.assertEqual(drift.samples, [0.0])


if __name__ == "__main__":
    unittest.main()
