import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from manga_translator import MangaTranslator
from manga_translator.text_rules import (
    apply_dictionary,
    load_dictionary,
    matches_filter_text,
)
from manga_translator.config import Config, Translator
from manga_translator.translators import (
    MAX_ONLINE_TRANSLATORS,
    dispatch,
    get_translator,
    translator_cache,
    unload,
)
from manga_translator.translators.nllb import NLLBTranslator


class TranslationLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_post_dictionary_is_per_page_and_literal(self):
        core = object.__new__(MangaTranslator)
        core.post_dict = [{"src": "Alice", "dst": "default"}]
        core.ignore_errors = False
        core._report_progress = AsyncMock()
        core._release_translation_batch_memory = Mock()
        core._batch_translate_texts = AsyncMock(return_value=["Alice"] * 3)
        pages = []
        for rules in ([{"src": "Alice", "dst": r"hero\1"}], [], None):
            config = Config()
            config.translator.enable_post_translation_check = False
            config.translator.post_dict = rules
            pages.append(
                (SimpleNamespace(text_regions=[SimpleNamespace(text="source")]), config)
            )
        await core._batch_translate_contexts(pages, 3)
        self.assertEqual(
            [ctx.text_regions[0].translation for ctx, _ in pages],
            [r"hero\1", "Alice", "default"],
        )

    async def test_offline_unload_reaches_model_wrapper(self):
        model = object.__new__(NLLBTranslator)
        model._loaded = True
        model._unload = AsyncMock()
        with patch.dict(
            translator_cache, {(Translator.nllb, "", ""): model}, clear=True
        ):
            await unload(Translator.nllb)
            model._unload.assert_awaited_once()
            self.assertFalse(model.is_loaded())

    def test_config_churn_keeps_offline_model_and_recent_translation(self):
        offline = object()
        with patch.dict(
            translator_cache, {(Translator.nllb, "", ""): offline}, clear=True
        ):
            for i in range(200):
                cfg = SimpleNamespace(system_prompt=str(i))
                last = get_translator(Translator.none, translator_config=cfg)
            self.assertIs(last, get_translator(Translator.none, translator_config=cfg))
            self.assertIs(offline, get_translator(Translator.nllb))
            self.assertEqual(len(translator_cache), MAX_ONLINE_TRANSLATORS + 1)

    async def test_chain_records_each_intermediate_translation(self):
        chain = SimpleNamespace(
            target_lang=None, chain=[(Translator.none, "ENG"), (Translator.none, "CHS")]
        )
        provider = AsyncMock()
        provider.translate.side_effect = [["first"], ["second"]]
        context = {}
        with patch(
            "manga_translator.translators.get_translator", return_value=provider
        ):
            self.assertEqual(await dispatch(chain, ["input"], args=context), ["second"])
        self.assertEqual(context["translations"], {"ENG": ["first"], "CHS": ["second"]})
        provider.unload.assert_not_awaited()

    async def test_targeted_chain_unloads_even_on_error(self):
        chain = SimpleNamespace(
            target_lang="CHS", chain=[(Translator.gemini_2stage, "CHS")]
        )
        provider = AsyncMock()
        provider.translate.side_effect = RuntimeError("failed")
        context = {}
        with patch(
            "manga_translator.translators.get_translator", return_value=provider
        ):
            with self.assertRaisesRegex(RuntimeError, "failed"):
                await dispatch(chain, ["input"], args=context)
        provider.translate.assert_awaited_once_with("auto", "CHS", ["input"], context)
        provider.unload.assert_awaited_once_with("cpu")

    def test_legacy_file_rules_preserve_order_and_do_not_insert_at_empty_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "rules.txt"
            path.write_text(
                "# comment\na.b | word\nword name\nremove\n | invalid\n",
                encoding="utf-8-sig",
            )
            self.assertEqual(
                apply_dictionary("a.b remove axb", load_dictionary(path)), "name  axb"
            )

    def test_filter_supports_compiled_config_and_invalid_expressions(self):
        config = Config(filter_text="first,second")
        self.assertTrue(matches_filter_text(config.re_filter_text, "SECOND"))
        self.assertFalse(matches_filter_text("[", "second"))

    async def test_selective_unloads_its_chosen_model(self):
        from manga_translator.translators.selective import SelectiveOfflineTranslator

        selector = object.__new__(SelectiveOfflineTranslator)
        selected = AsyncMock()
        selector._real_translator = selected
        await selector.unload()
        await selector.unload()
        selected.unload.assert_awaited_once()
        self.assertIsNone(selector._real_translator)
