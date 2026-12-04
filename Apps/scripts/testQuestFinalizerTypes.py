import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from questFinalizerTypes import identify, producers


class FinalizerTypeTests(unittest.TestCase):
    def test_isolate_and_exact_function_entry(self):
        prefix = "12-04 03:00:14.000 12 15 I BabylonFinalType: tid=15 gc=16 "
        module = "lib/arm64-v8a/libapp.so"
        row = prefix + "count=2 module=/data/app/pkg/base.apk!/" + module + " offset=104"
        rows = [row, row, row.replace("104", "105"), row.replace("gc=16", "gc=5"),
                row.replace("12 15", "13 15"), row.replace("tid=15", "tid=20"),
                row.replace("12 15", "12 16"), prefix + "overflow=7", row.replace("arm64-v8a", "..")]
        counts = producers(rows, 12, 15, 16)
        self.assertEqual((sum(counts.values()), counts[module, "104"]), (15, 4))
        with tempfile.TemporaryDirectory() as tmp, patch("subprocess.check_output") as nm:
            apk = Path(tmp) / "release.apk"
            with zipfile.ZipFile(apk, "w") as archive:
                archive.writestr(module, b"fixture")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                identify(apk, "0"*64, counts, "llvm-nm")
            nm.assert_not_called()
            nm.return_value = "000104 W Alias\n000104 T Wrapper\n000080 D NotCode"
            result = {r["offset"]: r for r in identify(apk, hashlib.sha256(apk.read_bytes()).hexdigest(), counts, "llvm-nm")}
            nm.assert_called_once()
            self.assertEqual(result["104"]["symbols"], ["Alias", "Wrapper"])
            self.assertFalse(result["105"]["symbols"])
            self.assertEqual(result["overflow"]["count"], 7)


if __name__ == "__main__":
    unittest.main()
