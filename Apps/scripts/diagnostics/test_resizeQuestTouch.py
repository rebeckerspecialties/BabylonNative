import io
import unittest

import numpy as np
from PIL import Image

from resizeQuestTouch import convert, half_texture


class TouchTextures(unittest.TestCase):
    def test_color_and_material_maps_use_different_transfer_functions(self):
        texels = np.empty((2048, 2048, 3), dtype=np.uint8)
        texels[:, ::2] = [0, 40, 0]
        texels[:, 1::2] = [255, 180, 0]
        source = io.BytesIO()
        Image.fromarray(texels).save(source, "PNG")
        for srgb, red, green in [(True, 188, 134), (False, 128, 110)]:
            with self.subTest(srgb=srgb):
                im = Image.open(io.BytesIO(half_texture(source.getvalue(), srgb)))
                self.assertEqual(im.size, (1024, 1024))
                self.assertEqual(im.getpixel((900, 500)), (red, green, 0))

    def test_unknown_asset_is_rejected_before_unpacking(self):
        with self.assertRaisesRegex(ValueError, "Unrecognized"):
            convert(b"unrelated GLB")


if __name__ == "__main__":
    unittest.main()
