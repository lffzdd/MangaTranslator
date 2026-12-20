from typing import Optional, List

from .common import CommonTranslator, OfflineTranslator, VALID_LANGUAGES as VALID_LANGUAGES
from .baidu import BaiduTranslator
from .deepseek import DeepseekTranslator
from .youdao import YoudaoTranslator
from .deepl import DeeplTranslator
from .papago import PapagoTranslator
from .caiyun import CaiyunTranslator
from .chatgpt import OpenAITranslator
from .chatgpt_2stage import ChatGPT2StageTranslator
from .nllb import NLLBTranslator, NLLBBigTranslator
from .sugoi import JparacrawlTranslator, JparacrawlBigTranslator, SugoiTranslator
from .m2m100 import M2M100Translator, M2M100BigTranslator
from .m2m100_hf import M2M100HFTranslator, M2M100HFBigTranslator
from .mbart50 import MBart50Translator
from .selective import SelectiveOfflineTranslator, prepare as prepare_selective_translator
from .none import NoneTranslator
from .original import OriginalTranslator
from .sakura import SakuraTranslator
from .qwen2 import Qwen2Translator, Qwen2BigTranslator
from .groq import GroqTranslator
from .gemini import GeminiTranslator
from .gemini_2stage import Gemini2StageTranslator
from .antigravity import AntigravityTranslator
from .custom_openai import CustomOpenAiTranslator
from ..config import Translator, TranslatorConfig, TranslatorChain
from ..utils import Context

OFFLINE_TRANSLATORS = {
    Translator.offline: SelectiveOfflineTranslator,
    Translator.nllb: NLLBTranslator,
    Translator.nllb_big: NLLBBigTranslator,
    Translator.sugoi: SugoiTranslator,
    Translator.jparacrawl: JparacrawlTranslator,
    Translator.jparacrawl_big: JparacrawlBigTranslator,
    Translator.m2m100: M2M100Translator,
    Translator.m2m100_big: M2M100BigTranslator,
    Translator.m2m100_hf: M2M100HFTranslator,
    Translator.m2m100_hf_big: M2M100HFBigTranslator,
    Translator.mbart50: MBart50Translator,
    Translator.qwen2: Qwen2Translator,
    Translator.qwen2_big: Qwen2BigTranslator,
}

GPT_TRANSLATORS = {
    Translator.chatgpt: OpenAITranslator,
    Translator.chatgpt_2stage: ChatGPT2StageTranslator,
    Translator.deepseek: DeepseekTranslator,
    Translator.groq:GroqTranslator,
    Translator.custom_openai: CustomOpenAiTranslator,
    Translator.gemini: GeminiTranslator,
    Translator.gemini_2stage: Gemini2StageTranslator,
    Translator.antigravity: AntigravityTranslator,
}


TRANSLATORS = {
    Translator.youdao: YoudaoTranslator,
    Translator.baidu: BaiduTranslator,
    Translator.deepl: DeeplTranslator,
    Translator.papago: PapagoTranslator,
    Translator.caiyun: CaiyunTranslator,
    Translator.none: NoneTranslator,
    Translator.original: OriginalTranslator,
    Translator.sakura: SakuraTranslator,
    **GPT_TRANSLATORS,
    **OFFLINE_TRANSLATORS,
}
MAX_ONLINE_TRANSLATORS = 32
translator_cache: dict[tuple, CommonTranslator] = {}

def get_translator(key: Translator | str, *args, translator_config: Optional[TranslatorConfig] = None, **kwargs) -> CommonTranslator:
    key = Translator(key)
    if key not in TRANSLATORS:
        raise ValueError(f'Could not find translator for: "{key}". Choose from the following: %s' % ','.join(TRANSLATORS))
    if key in OFFLINE_TRANSLATORS:
        # Never duplicate multi-GB local model weights across config variants;
        # offline translators are serialized by PipelineEngine's lock.
        cache_key: tuple = (key, '', '')
    else:
        model = str(getattr(translator_config, 'model', None) or '')
        credential_handle = str(getattr(translator_config, 'credential_handle', None) or '')
        target_lang = str(getattr(translator_config, 'target_lang', None) or '')
        temperature = getattr(translator_config, 'temperature', None)
        system_prompt = str(getattr(translator_config, 'system_prompt', None) or '').strip()
        gpt_config = str(getattr(translator_config, 'gpt_config', None) or '')
        cache_key = (key, model, credential_handle, target_lang, temperature, system_prompt, gpt_config)
    # Dict insertion order gives LRU eviction without duplicating offline weights.
    translator = translator_cache.pop(cache_key, None)
    if translator is None:
        translator = TRANSLATORS[key](*args, **kwargs)
        if key not in OFFLINE_TRANSLATORS:
            online = [entry for entry in translator_cache if entry[0] not in OFFLINE_TRANSLATORS]
            if len(online) >= MAX_ONLINE_TRANSLATORS:
                # Drop only the cache reference. An in-flight dispatch still owns its instance.
                del translator_cache[online[0]]
    translator_cache[cache_key] = translator
    return translator


prepare_selective_translator(get_translator)

async def prepare(chain: TranslatorChain, progress_callback=None, translator_config: Optional[TranslatorConfig] = None):
    for key, tgt_lang in chain.chain:
        translator = get_translator(key, translator_config=translator_config)
        translator.supports_languages('auto', tgt_lang, fatal=True)
        if isinstance(translator, OfflineTranslator):
            await translator.download(progress_callback=progress_callback)

async def dispatch(
    chain: TranslatorChain,
    queries: List[str],
    translator_config: Optional[TranslatorConfig] = None,
    use_mtpe: bool = False,
    args: Optional[Context] = None,
    device: str = "cpu",
) -> List[str]:
    if not queries:
        return queries

    unload_after_step = chain.target_lang is not None
    record_steps = args is not None and not unload_after_step
    if record_steps:
        args["translations"] = {}
    for key, target in chain.chain:
        translator = get_translator(key, translator_config=translator_config)
        if isinstance(translator, OfflineTranslator):
            await translator.load("auto", target, device)
        try:
            if translator_config:
                translator.parse_args(translator_config)
            two_stage = key in (Translator.gemini_2stage, Translator.chatgpt_2stage)
            queries = await translator.translate("auto", target, queries, args if two_stage else use_mtpe)
            if record_steps:
                args["translations"][target] = queries
        finally:
            if unload_after_step:
                await translator.unload(device)
    return queries


async def dispatch_batch(chain: TranslatorChain, batch_queries: List[List[str]], translator_config: Optional[TranslatorConfig] = None, use_mtpe: bool = False, args:Optional[Context] = None, device: str = 'cpu') -> List[List[str]]:
    """
    批量翻译调度器，将多个文本列表一次性发送给翻译器
    Args:
        chain: 翻译器链
        batch_queries: 批量查询列表，每个元素是一个字符串列表
        translator_config: 翻译器配置
        use_mtpe: 是否使用机器翻译后编辑
        args: 上下文参数
        device: 设备
    Returns:
        批量翻译结果列表
    """
    if not batch_queries or not any(batch_queries):
        return batch_queries
    
    # 将批量查询平铺为单一列表
    flat_queries = []
    query_mapping = []  # 记录每个查询属于哪个批次
    
    for batch_idx, queries in enumerate(batch_queries):
        for query in queries:
            flat_queries.append(query)
            query_mapping.append(batch_idx)
    
    # 使用现有的翻译调度器处理平铺的查询列表
    flat_results = await dispatch(chain, flat_queries, translator_config, use_mtpe, args, device)
    
    # 将结果重新分组回批量结构
    batch_results = [[] for _ in batch_queries]
    for result, batch_idx in zip(flat_results, query_mapping):
        batch_results[batch_idx].append(result)
    
    return batch_results

async def unload(key: Translator):
    for cache_key in [item for item in translator_cache if item[0] == key]:
        translator = translator_cache.pop(cache_key, None)
        if translator is not None and (
            isinstance(translator, OfflineTranslator) or key == Translator.antigravity
        ):
            await translator.unload()
