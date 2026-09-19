import os
import unittest

from manga_translator.rendering import text_render


class FontFallbackTests(unittest.TestCase):
    def setUp(self):
        text_render.FONT_SELECTION = []

    def test_missing_local_fonts_do_not_break_bundled_rendering(self):
        self.assertTrue(os.path.isfile(text_render.get_default_font_path()))

        text_render.set_font('C:/not-a-real-font.ttf')

        self.assertTrue(text_render.FONT_SELECTION)

    def test_missing_language_profile_falls_back_to_bundled_font(self):
        text_render.set_font_for_language('', 'ENG')

        self.assertTrue(text_render.FONT_SELECTION)
