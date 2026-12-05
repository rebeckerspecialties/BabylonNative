import unittest

from questPortalResolution import comparable_pose, score, widths


class PortalResolutionTests(unittest.TestCase):
    def setUp(self):
        self.pose = "portal=0,0,2:camera=0,1,0:yaw=0.01:floorPlane=none"
        self.rows = [
            "1.0 42 42 I BabylonNative: OpenXR Vulkan projection: 2032x2245, 2 slices, 1 sample(s), format 43",
            "2.0 42 42 I BabylonNative: gtvbao=cosine-weighted",
            "3.0 42 42 I BabylonNative: OpenXR session state: 5",
            "4.0 42 42 I BabylonNative: native-xr-portal:placed:" + self.pose,
            *[f"{t}.5 42 42 I VrApi : FPS=15/60,App=50.1ms,TW=4.1ms" for t in range(12, 35)],
        ]

    def test_plain_launcher_receipt(self):
        result = score("\n".join(self.rows), "42", 2032)
        self.assertEqual((result["fps"], result["height"], result["bins"]), (15, 2245, 22))
        self.assertIsNone(score("\n".join(self.rows), "42", 2030))
        self.assertEqual(list(widths(2032, 2028)), [2032, 2030, 2028])

    def test_reject_missing_interval_and_wrong_refresh(self):
        with self.assertRaisesRegex(ValueError, "Gapped"):
            score("\n".join(r for r in self.rows if not r.startswith("20.5")), "42", 2032)
        with self.assertRaisesRegex(ValueError, "Expected 60 Hz"):
            score("\n".join(self.rows).replace("/60,", "/72,"), "42", 2032)

    def test_compare_to_original_pose(self):
        self.assertTrue(comparable_pose(self.pose, "portal=0.01,0,2:camera=0,1,0:yaw=6.29:floorPlane=none"))
        self.assertFalse(comparable_pose(self.pose, self.pose.replace("0,0,2", "0,0,2.1")))

    def test_reject_startup_exception_before_projection(self):
        with self.assertRaisesRegex(ValueError, "startup exception"):
            score("1.0 42 42 I BabylonNative: runner:error:cannot prepare scene", "42", 2032)


if __name__ == "__main__":
    unittest.main()
