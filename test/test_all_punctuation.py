import unittest
from manga_translator.rendering import text_render

class PunctuationRenderTests(unittest.TestCase):
    def setUp(self):
        text_render.set_font(text_render.get_default_font_path())

    def test_no_missing_glyphs_for_dialogues(self):
        test_cases = [
            '那开始吧',
            '如果我赢了\n——就这样吧',
            '今晚这家店的消费就一笔勾销。',
            '而且不管胜负结果如何，今晚要是能让我留宿就好了呢',
            '如果我赢了的话，就能得到情报吧？',
            '果然还是打算吃霸王餐吗……',
            '我押上「我」',
            '情报自不用说，把「我」按照弟弟君的愿望随意处置也可以哦',
        ]
        face = text_render.get_cached_font(text_render.get_default_font_path())
        all_missing = []
        for tc in test_cases:
            for c in tc:
                if c in ('\n', ' '):
                    continue
                mapped, _ = text_render.CJK_Compatibility_Forms_translate(c, 1)
                idx = face.get_char_index(mapped)
                if idx == 0:
                    all_missing.append((c, mapped, hex(ord(mapped))))
        self.assertEqual(all_missing, [], f"Characters resulting in missing glyphs: {all_missing}")

if __name__ == '__main__':
    unittest.main()
