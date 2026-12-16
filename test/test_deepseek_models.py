import unittest
from unittest.mock import patch

from manga_translator.translators import keys


class DeepSeekModelTests(unittest.TestCase):
    def test_catalog_labels_match_chat_ids(self):
        self.assertEqual(keys.deepseek_model_id("DeepSeek-V4.1-Flash"), "deepseek-flash")
        self.assertEqual(keys.deepseek_model_id("DeepSeek-V4-Pro"), "deepseek-v4-pro")

    def test_preserve_explicit_and_configured_models(self):
        with patch.object(keys, "DEEPSEEK_MODEL", "Configured"):
            self.assertEqual(keys.deepseek_model_id(None), "Configured")
            self.assertEqual(keys.deepseek_model_id(" Custom-ID "), "Custom-ID")
        with patch.object(keys, "DEEPSEEK_MODEL", ""):
            self.assertEqual(keys.deepseek_model_id(" "), "deepseek-flash")
