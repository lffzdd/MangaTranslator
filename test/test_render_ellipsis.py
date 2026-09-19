import unittest
import numpy as np
from manga_translator.rendering import text_render


class EllipsisRenderTests(unittest.TestCase):
    def setUp(self):
        text_render.set_font(text_render.get_default_font_path())

    def test_cjk_translate_rotates_ellipsis_and_choonpu_in_vertical(self):
        char, rot = text_render.CJK_Compatibility_Forms_translate('…', 1)
        self.assertEqual(char, '…')
        self.assertEqual(rot, 90)

        char, rot = text_render.CJK_Compatibility_Forms_translate('⋯', 1)
        self.assertEqual(char, '⋯')
        self.assertEqual(rot, 90)

        char, rot = text_render.CJK_Compatibility_Forms_translate('ー', 1)
        self.assertEqual(char, 'ー')
        self.assertEqual(rot, 90)

    def test_cjk_translate_does_not_rotate_in_horizontal(self):
        char, rot = text_render.CJK_Compatibility_Forms_translate('…', 0)
        self.assertEqual(char, '…')
        self.assertEqual(rot, 0)

        char, rot = text_render.CJK_Compatibility_Forms_translate('ー', 0)
        self.assertEqual(char, 'ー')
        self.assertEqual(rot, 0)

    def test_compact_special_symbols(self):
        self.assertEqual(text_render.compact_special_symbols('...'), '…')
        self.assertEqual(text_render.compact_special_symbols('..'), '…')
        self.assertEqual(text_render.compact_special_symbols('......'), '……')

    def test_put_text_vertical_with_ellipsis_and_border(self):
        result = text_render.put_text_vertical(
            font_size=32,
            text='等等……',
            h=300,
            alignment='center',
            fg=(0, 0, 0),
            bg=(255, 255, 255),
            line_spacing=0,
        )
        self.assertIsNotNone(result)
        self.assertIsInstance(result, np.ndarray)
        self.assertGreater(result.shape[0], 0)
        self.assertGreater(result.shape[1], 0)
        self.assertTrue(np.any(result[:, :, 3] > 0))

    def test_put_text_vertical_with_prolonged_sound_mark(self):
        result = text_render.put_text_vertical(
            font_size=32,
            text='啊ーー',
            h=300,
            alignment='center',
            fg=(0, 0, 0),
            bg=(255, 255, 255),
            line_spacing=0,
        )
        self.assertIsNotNone(result)
        self.assertGreater(result.shape[0], 0)
        self.assertGreater(result.shape[1], 0)
        self.assertTrue(np.any(result[:, :, 3] > 0))


if __name__ == '__main__':
    unittest.main()
