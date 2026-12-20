import random
import re
import time
from google import genai
from google.genai import types

import asyncio
from typing import List, Optional, Tuple
from .common import MissingAPIKeyException, InvalidServerResponse
from .keys import GEMINI_API_KEY, GEMINI_MODEL
from .common_gpt import (
    CommonGPTTranslator,
    PROMPT_INDEX_TAG_RE,
    _CommonGPTTranslator_JSON,
    strip_prompt_index_tags,
)
from .usage import record_gemini_usage, record_translation_retry, record_translation_split


_RETRY_DELAY_RE = re.compile(
    r"(?:please\s+retry\s+in\s+|['\"]retryDelay['\"]\s*:\s*['\"])(\d+(?:\.\d+)?)s",
    re.IGNORECASE,
)


def _is_timeout(error: BaseException) -> bool:
    """A request that got no answer in time, whichever layer noticed it."""
    if isinstance(error, (asyncio.TimeoutError, TimeoutError)):
        return True
    names = {cls.__name__ for cls in type(error).__mro__}
    return any("Timeout" in name for name in names)


def _parse_retry_delay_seconds(msg: str) -> Optional[float]:
    match = _RETRY_DELAY_RE.search(msg or "")
    if not match:
        return None
    try:
        seconds = float(match.group(1))
    except ValueError:
        return None
    return max(2.0, min(65.0, seconds))


def _classify_gemini_api_error(exc: Exception) -> Tuple[str, Optional[float]]:
    """Classify a Gemini API error into (action, advised_delay_seconds).

    Actions:
      - 'fatal_client': permanent 4xx (400/401/403/404) — fail immediately.
      - 'fatal_quota': daily quota exhausted or zero-limit tier — fail immediately.
      - 'rate_limit': temporary per-minute (RPM/TPM) 429 — back off & retry.
      - 'transient': 5xx / unavailable / server glitch — back off & retry.
    """
    msg = str(exc or "")
    lower = msg.lower()
    code = getattr(exc, "code", None)
    if not isinstance(code, int):
        code_match = re.match(r"\s*(\d{3})\b", msg)
        code = int(code_match.group(1)) if code_match else None

    # 1. Permanent client / auth / retired-model errors must never retry.
    if code in (400, 401, 403, 404) or any(
        token in lower
        for token in (
            "404 not_found",
            "401 unauthenticated",
            "403 permission_denied",
            "400 invalid_argument",
            "is no longer available",
            "api_key_invalid",
        )
    ):
        return ("fatal_client", None)

    retry_delay = _parse_retry_delay_seconds(msg)
    is_per_minute = any(
        token in lower
        for token in (
            "perminute",
            "per minute",
            "requests per minute",
            "tokens per minute",
        )
    )
    is_daily_or_zero = (
        "generaterequestsperday" in lower
        or "perday" in lower
        or "requests per day" in lower
        or re.search(r"\blimit:\s*0\b", lower) is not None
    )

    if is_daily_or_zero and not is_per_minute:
        return ("fatal_quota", None)

    if code == 429 or "resource_exhausted" in lower or "429" in lower:
        # Only treat generic "quota exceeded" as fatal when it is NOT a
        # per-minute RPM limit and carries no retryDelay hint.
        if "quota exceeded" in lower and not is_per_minute and retry_delay is None:
            return ("fatal_quota", None)
        return ("rate_limit", retry_delay)

    if "quota exceeded" in lower and not is_per_minute and retry_delay is None:
        return ("fatal_quota", None)

    return ("transient", retry_delay)


def _extract_response_text(response) -> Optional[str]:
    """Extract concatenated non-thought text parts without triggering google-genai's
    noisy `thought_signature` warning emitted by `response.text` on Gemini 3.x."""
    candidates = getattr(response, "candidates", None)
    if candidates:
        content = getattr(candidates[0], "content", None)
        parts = getattr(content, "parts", None) if content is not None else None
        if parts:
            text_chunks = [
                part.text
                for part in parts
                if getattr(part, "text", None) is not None and not getattr(part, "thought", False)
            ]
            if text_chunks:
                return "".join(text_chunks)
            return None
    return getattr(response, "text", None)


# Text Formatting:
# For Windows: enable ANSI escape code support
from colorama import init as initColorama

BOLD='\033[1m' # Bold text
NRML='\033[0m' # Revert to Normal formatting

class GeminiTranslator(CommonGPTTranslator):
    _INVALID_REPEAT_COUNT = 0  # 现在这个参数没意义了
    _MAX_REQUESTS_PER_MINUTE = 9999  # 无RPM限制
    # How long one request may wait for an answer before it is retried (seconds).
    # Without it a request the server never answers waits forever and holds a
    # translation slot, so every page behind it stops. Thinking models can take
    # a while on a full page, hence not shorter.
    _TIMEOUT = 90
    _RETRY_ATTEMPTS = 3  # 在放弃之前重试错误请求的次数
    _TIMEOUT_RETRY_PAUSE = 2  # seconds between a timed-out request and its retry
    _TIMEOUT_RETRY_ATTEMPTS = 3  # 在放弃之前重试超时请求的次数
    _RATELIMIT_RETRY_ATTEMPTS = 5  # 遇到每分钟 RPM 429 限流时的最大等待重试次数

    # 最大令牌数量，用于控制处理的文本长度
    # Maximum token count for controlling the length of text processed
    _MAX_TOKENS = 8192

    # 将每个 prompt 限制为最大输出 tokens 的 50％。
    # （这是一个任意比率，用于解释语言之间的差异。）
    # 
    # Limit each prompt to 50% max output tokens. 
    # (This is an arbitrary ratio to account for variance between languages.)
    _MAX_TOKENS_IN = _MAX_TOKENS // 2

    # From: https://ai.google.dev/gemini-api/docs/models/gemini#available-languages
    '''
    _LANGUAGE_CODE_MAP= {
                            'ar': 'Arabic',
                            'bn': 'Bengali',
                            'bg': 'Bulgarian',
                            'zh': 'Chinese simplified and traditional',
                            'hr': 'Croatian',
                            'cs': 'Czech',
                            'da': 'Danish',
                            'nl': 'Dutch',
                            'en': 'English',
                            'et': 'Estonian',
                            'fi': 'Finnish',
                            'fr': 'French',
                            'de': 'German',
                            'el': 'Greek',
                            'iw': 'Hebrew',
                            'hi': 'Hindi',
                            'hu': 'Hungarian',
                            'id': 'Indonesian',
                            'it': 'Italian',
                            'ja': 'Japanese',
                            'ko': 'Korean',
                            'lv': 'Latvian',
                            'lt': 'Lithuanian',
                            'no': 'Norwegian',
                            'pl': 'Polish',
                            'pt': 'Portuguese',
                            'ro': 'Romanian',
                            'ru': 'Russian',
                            'sr': 'Serbian',
                            'sk': 'Slovak',
                            'sl': 'Slovenian',
                            'es': 'Spanish',
                            'sw': 'Swahili',
                            'sv': 'Swedish',
                            'th': 'Thai',
                            'tr': 'Turkish',
                            'uk': 'Ukrainian',
                            'vi': 'Vietnamese',
                        }
    '''

    _MIN_CACHE_TOKENS = 4096 # Minimum tokens required to use Context Cache
                            # Source: https://ai.google.dev/gemini-api/docs/caching?lang=python#considerations
    
    _CACHE_TTL = 3600 # Set the Context Cache lifespan (seconds)
    _CACHE_TTL_BUFFER = 300 # Refresh the Context Cache once current time is within this many seconds of expiring

    def __init__(self):
        self.model = GEMINI_MODEL or 'gemini-flash-latest'
        _CONFIG_KEY = 'gemini.' + self.model
        CommonGPTTranslator.__init__(self, config_key=_CONFIG_KEY)

        # Initialize colorama for ANSI encoding support (Only required on Windows)
        initColorama()

        self._canUseCache = False
        self._capabilities_model = None
        self._capabilities_lock = None
        self._cache_lock = None
        self.cached_content = None
        self.templateCache = None
        self.cachedVals = {None}
        self.client = None
        self._current_api_key = None
        self._cooldown_until = 0.0

        self.safety_settings = [
            {"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_HATE_SPEECH", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_SEXUALLY_EXPLICIT", "threshold": "BLOCK_NONE"},
            {"category": "HARM_CATEGORY_DANGEROUS_CONTENT", "threshold": "BLOCK_NONE"},
        ]
        self.token_count = 0
        self.token_count_last = 0 
        self.config = None

        if GEMINI_API_KEY:
            try:
                self._init_client(GEMINI_API_KEY)
            except Exception as e:
                self.logger.warning(f"Could not initialize default Gemini client from environment: {e}")

    def _init_client(self, api_key: str):
        # The SDK's own calls (some synchronous) stop waiting after _TIMEOUT too.
        self.client = genai.Client(api_key=api_key, http_options=types.HttpOptions(timeout=int(self._TIMEOUT * 1000)))
        self._current_api_key = api_key
        # Defer the network model-capability lookup to async `_ensure_capabilities`
        # so `parse_args()` never blocks the asyncio event loop.
        self._capabilities_model = None
        self._canUseCache = False
        self.templateCache = None

    async def _generate(self, **kwargs):
        """One generate_content request that gives up after _TIMEOUT."""
        return await asyncio.wait_for(self.client.aio.models.generate_content(**kwargs), timeout=self._TIMEOUT * 1.05)

    async def _ensure_capabilities(self):
        self._ensure_client()
        if self._capabilities_model == self.model:
            return
        if self._capabilities_lock is None:
            self._capabilities_lock = asyncio.Lock()
        async with self._capabilities_lock:
            if self._capabilities_model == self.model:
                return
            try:
                model_info = await asyncio.to_thread(self.client.models.get, model=self.model)
                supported = getattr(model_info, 'supported_actions', []) or []
                self._canUseCache = 'createCachedContent' in supported
                if hasattr(model_info, 'output_token_limit') and model_info.output_token_limit:
                    self._MAX_TOKENS = model_info.output_token_limit
                    self._MAX_TOKENS_IN = self._MAX_TOKENS // 2
            except Exception as e:
                self.logger.warning(f"Could not query capabilities for {self.model}: {e}")
                self._canUseCache = False
            self._capabilities_model = self.model

    async def _ensure_context_cache(self, to_lang: str) -> bool:
        await self._ensure_capabilities()
        if not self._canUseCache:
            return False
        if not self._needRecache() and self.templateCache is not None:
            return True
        if self._cache_lock is None:
            self._cache_lock = asyncio.Lock()
        async with self._cache_lock:
            if not self._canUseCache:
                return False
            if not self._needRecache() and self.templateCache is not None:
                return True
            try:
                await asyncio.to_thread(self._createContext, to_lang)
                return self.templateCache is not None
            except Exception as e:
                self.logger.warning(
                    f"\nContext Cache is supported on this model, but the cache could not be created: {e}\n"
                    "Context Caching will be disabled for this request."
                )
                self._canUseCache = False
                self.templateCache = None
                return False

    def _ensure_client(self):
        if self.client is None:
            if GEMINI_API_KEY:
                self._init_client(GEMINI_API_KEY)
            else:
                raise MissingAPIKeyException('未配置 Gemini API Key，请先在界面的【Key 密码箱】中添加并挂载有效的 API Key。')

    @property
    def useCache(self) -> bool:
        """
        Whether or not to use Context Caching.
        """
        if self._canUseCache:
            try:
                if self._needRecache():
                    self._createContext(to_lang=self.to_lang)
                return self.templateCache is not None
            except Exception as e:
                self.logger.warning(
                    f"\nContext Cache is supported on this model, but the cache could not be created: {e}\n"
                    "Context Caching will be disabled for this request."
                )
                self._canUseCache = False
                self.templateCache = None
        return False

    def parse_args(self, args: CommonGPTTranslator):
        super().parse_args(args)
        
        # 1. Dynamic model
        req_model = getattr(args, 'model', None)
        if req_model and str(req_model).strip():
            target_model = str(req_model).strip()
            if target_model != self.model:
                self.model = target_model
                self._capabilities_model = None
                self._canUseCache = False
                self.templateCache = None
        elif not getattr(self, 'model', None):
            self.model = GEMINI_MODEL or 'gemini-flash-latest'

        # 2. Dynamic API Key
        req_key = getattr(args, 'api_key', None)
        if req_key and str(req_key).strip():
            key_val = str(req_key).strip()
            if self.client is None or self._current_api_key != key_val:
                self._init_client(key_val)
        elif self.client is None and GEMINI_API_KEY:
            self._init_client(GEMINI_API_KEY)

        # Initialize mode-specific components AFTER config is loaded
        if self.json_mode:
            self._init_json_mode()
        else:
            self._init_standard_mode()

    def _init_json_mode(self):
        """Activate JSON-specific behavior"""
        self._json_funcs = _GeminiTranslator_json(self)

        self._createContext = self._json_funcs._createContext
        self._request_translation = self._json_funcs._request_translation
        self._assemble_prompts = self._json_funcs._assemble_prompts
        self._parse_response = self._json_funcs._parse_response

    def _init_standard_mode(self):
        """Use default method implementations"""
        self._assemble_prompts = super()._assemble_prompts


    def count_tokens(self, text: str) -> int:
        # Uses the synchronous call (`client`) instead of asynchronous (`client.aio`)
        #   for compatibility with `common_gpt` 's `assemble_prompt`
        self._ensure_client()
        return self.client.models.count_tokens(model=self.model, contents=text).total_tokens
    
    def _createContext(self, to_lang: str): 
        self._ensure_client()
        chatSamples=None
        sysTemplate=self.chat_system_template.format(to_lang=to_lang)
        
        # Store cached values for printing to logger:
        self.cachedVals={'System Prompt (Cached)': sysTemplate}

        # 如果需要先给出示例对话
        # Add chat samples if available
        lang_chat_samples = self.get_chat_sample(to_lang)
        if lang_chat_samples:
            chatSamples=[
                types.Content(role='user',  parts=[types.Part.from_text(text=lang_chat_samples[0])]),
                types.Content(role='model', parts=[types.Part.from_text(text=lang_chat_samples[1])]),
            ]
            self.cachedVals['Sample (Cached): User'] = lang_chat_samples[0]
            self.cachedVals['Sample (Cached): Model'] = lang_chat_samples[1]

        self.templateCache = self.client.caches.create(model=self.model,
                                                        config=types.CreateCachedContentConfig(
                                                            contents=chatSamples,
                                                            system_instruction=sysTemplate,
                                                            display_name='TranslationCache',
                                                            ttl=f'{self._CACHE_TTL}s',
                                                        ),
                                                    )
        
    def _needRecache(self) -> bool:
        if self.templateCache is None:
            return True

        # expire_time (as seconds) - now (as seconds)
        delta = (
                    # Get expire_time as unix timestamp
                    self.templateCache.expire_time.timestamp()
                    -
                    # Access `datetime.datetime` library through through the variable. 
                    # Get current time as unixtimestamp
                    self.templateCache.expire_time.now().timestamp()
            )
        
        # If cache expire_time is less than 5 minutes (300 seconds) in the future: return True
        return delta < self._CACHE_TTL_BUFFER

    async def _wait_for_cooldown(self) -> None:
        """Pause if another concurrent worker recently received a 429 retryDelay."""
        while True:
            remaining = self._cooldown_until - time.monotonic()
            if remaining <= 0:
                return
            # Stagger wake-up across concurrent workers to prevent a thundering herd.
            await asyncio.sleep(remaining + random.uniform(0.15, 1.5))

    def _extend_cooldown(self, delay_seconds: float) -> None:
        target = time.monotonic() + max(0.0, delay_seconds)
        if target > self._cooldown_until:
            self._cooldown_until = target

    async def _translate(self, from_lang: str, to_lang: str, queries: List[str]) -> List[str]:
        self._ensure_client()
        self.to_lang=to_lang # Export `to_lang`
        translations = [''] * len(queries)  
        self.logger.debug(f'Model: {self.model}, Temperature: {self.temperature}, TopP: {self.top_p}')  
        MAX_SPLIT_ATTEMPTS = 5  # Default max split attempts  
        RETRY_ATTEMPTS = self._RETRY_ATTEMPTS  

        async def translate_batch(prompt_queries, prompt_query_indices, split_level=0):  
            nonlocal MAX_SPLIT_ATTEMPTS
            split_prefix = ' (split)' if split_level > 0 else ''  

            # Iterate every prompt chunk when the batch exceeds _MAX_TOKENS_IN.
            chunks = list(self._assemble_prompts(from_lang, to_lang, prompt_queries))
            if len(chunks) > 1:
                offset = 0
                for _, chunk_size in chunks:
                    sub_queries = prompt_queries[offset : offset + chunk_size]
                    sub_indices = prompt_query_indices[offset : offset + chunk_size]
                    offset += chunk_size
                    if not await translate_batch(sub_queries, sub_indices, split_level):
                        return False
                return True

            prompt, query_size = chunks[0]

            parse_attempt = 0
            server_error_attempt = 0
            rate_limit_attempt = 0
            timeout_attempt = 0
            while True:
                try:
                    await self._wait_for_cooldown()
                    response = await self._request_translation(to_lang, prompt)
                    try:
                        new_translations = self._parse_response(response, prompt_queries)
                    except Warning as w:
                        parse_attempt += 1
                        self.logger.warning(w)
                        if parse_attempt >= RETRY_ATTEMPTS:
                            break
                        self.logger.warning(f"Retrying...(Attempt {parse_attempt})")
                        continue
                    except Exception as e:
                        parse_attempt += 1
                        self.logger.error(e)
                        if parse_attempt >= RETRY_ATTEMPTS:
                            break
                        self.logger.error(f"Retrying...(Attempt {parse_attempt})")
                        continue

                    if len(new_translations) < query_size:
                        # Try splitting by newlines instead
                        new_translations = [line for line in re.split(r'\r?\n', response) if line.strip()]

                    if len(new_translations) < query_size:
                        parse_attempt += 1
                        if parse_attempt >= RETRY_ATTEMPTS:
                            break
                        remaining_attempts = RETRY_ATTEMPTS - parse_attempt
                        self.logger.warning(f'Incomplete response, remaining {remaining_attempts} time(s) before splitting the translation.')
                        continue

                    # Trim excess translations and pad if necessary
                    new_translations = new_translations[:query_size] + [''] * (query_size - len(new_translations))
                    # Clean translations by keeping only the content before the first newline
                    new_translations = [t.split('\n')[0].strip() for t in new_translations]
                    # Strip any standard or malformed `<|N|>` / `<|7|+>` / `<|3%|>` prompt markers
                    new_translations = [strip_prompt_index_tags(t) for t in new_translations]
                    # Check if any translations are empty
                    if any(not t.strip() for t in new_translations):
                        self.logger.warning('Empty translations detected. Resplitting the batch.')
                        break  # Exit retry loop and trigger split logic below

                    # Store the translations in the correct indices
                    for idx, translation in zip(prompt_query_indices, new_translations):
                        translations[idx] = translation

                    # Log progress
                    self.logger.info(f'Batch translated: {len([t for t in translations if t])}/{len(queries)} completed.')
                    self.logger.debug(f'Completed translations: {[t if t else queries[i] for i, t in enumerate(translations)]}')
                    return True  # Successfully translated this batch

                except genai.errors.APIError as e:
                    action, advised_delay = _classify_gemini_api_error(e)
                    msg = str(e)
                    if action == "fatal_client":
                        self.logger.error(f'Gemini non-retryable client error on model {self.model}: {msg}')
                        raise
                    if action == "fatal_quota":
                        self.logger.error(f'Gemini daily/account quota exhausted for model {self.model}: {msg}')
                        raise
                    if action == "rate_limit":
                        rate_limit_attempt += 1
                        if rate_limit_attempt > self._RATELIMIT_RETRY_ATTEMPTS:
                            self.logger.error(
                                f'Gemini rate limit persisted after {self._RATELIMIT_RETRY_ATTEMPTS} retries on model {self.model}: {msg}'
                            )
                            raise
                        delay = advised_delay if advised_delay is not None else min(60.0, max(20.0, float(2 ** rate_limit_attempt * 5)))
                        # Coordinate cooldown across all concurrent workers so they don't keep hammering 429.
                        self._extend_cooldown(delay)
                        self.logger.warning(
                            f'Gemini RPM rate limit hit (attempt {rate_limit_attempt}/{self._RATELIMIT_RETRY_ATTEMPTS}); '
                            f'cooling down {delay:.1f}s before retrying'
                        )
                        record_translation_retry()
                        await self._wait_for_cooldown()
                        continue

                    server_error_attempt += 1
                    delay = advised_delay if advised_delay is not None else min(60.0, float(2 ** server_error_attempt))
                    if 'UNAVAILABLE' in msg or '503' in msg:
                        delay = max(delay, 15.0)
                    if server_error_attempt >= self._RETRY_ATTEMPTS:
                        self.logger.error(
                            f'Gemini encountered a server error on model {self.model}: {msg}')
                        raise
                    record_translation_retry()
                    self.logger.warning(f'Restarting request due to a server error. Attempt: {server_error_attempt}, sleep {delay:.1f}s')
                    await asyncio.sleep(delay)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    if _is_timeout(e):
                        timeout_attempt += 1
                        if timeout_attempt >= self._TIMEOUT_RETRY_ATTEMPTS:
                            self.logger.error(f'Gemini did not answer within {self._TIMEOUT}s, {timeout_attempt} times in a row, on model {self.model}')
                            raise TimeoutError(f'Gemini 连续 {timeout_attempt} 次在 {self._TIMEOUT} 秒内没有回应（模型 {self.model}）') from e
                        record_translation_retry()
                        self.logger.warning(f'Gemini did not answer within {self._TIMEOUT}s; retrying (attempt {timeout_attempt}/{self._TIMEOUT_RETRY_ATTEMPTS})')
                        await asyncio.sleep(self._TIMEOUT_RETRY_PAUSE)
                        continue
                    parse_attempt += 1
                    self.logger.error(f'Error during translation attempt: {e}')
                    if parse_attempt >= RETRY_ATTEMPTS:
                        raise
                    record_translation_retry()
                    await asyncio.sleep(1)  

            # If retries exhausted and still not successful, proceed to split if allowed  
            if split_level < MAX_SPLIT_ATTEMPTS and len(prompt_queries) > 1:
                record_translation_split()
                if split_level == 0:  
                    self.logger.warning('Retry limit reached. Starting to split the translation batch.')  
                else:  
                    self.logger.warning('Further splitting the translation batch due to persistent errors.')  
                mid_index = len(prompt_queries) // 2  
                futures = []  
                # Split the batch into two halves  
                for sub_queries, sub_indices in [   
                    (prompt_queries[:mid_index], prompt_query_indices[:mid_index]),  
                    (prompt_queries[mid_index:], prompt_query_indices[mid_index:]),  
                ]:  
                    if sub_queries:  
                        futures.append(translate_batch(sub_queries, sub_indices, split_level + 1))  
                results = await asyncio.gather(*futures)  
                return all(results)  
            else:  
                self.logger.error('Maximum split attempts reached. Unable to translate the following queries:')  
                for idx in prompt_query_indices:  
                    self.logger.error(f'Query: {queries[idx]}')  
                return False  # Indicate failure for this batch   

        # Begin translation process
        await self._ensure_capabilities()
        prompt_queries = queries
        prompt_query_indices = list(range(len(queries)))
        if prompt_queries:
            ok = await translate_batch(prompt_queries, prompt_query_indices)
            if not ok:
                raise InvalidServerResponse('Gemini failed to translate all queries after retries and splits')

        self.logger.debug(translations)  
        if self.token_count_last:  
            self.logger.info(f'Used {self.token_count_last} tokens (Total: {self.token_count})')  
        return translations

    def formatLog(self, vals: dict) -> str:
        return '\n---\n'.join(f"\n{BOLD}{aKey}{NRML}:\n{aVal}" 
                                for aKey, aVal in vals.items()
                            )

    async def _request_translation(self, to_lang: str, prompt: str) -> str:
        config_kwargs = {
                            'safety_settings': self.safety_settings,
                            'top_p': self.top_p,
                            'temperature': self.temperature,
                        }
        
        messages=[]

        # Store values to be printed to logger
        loggerVals={}
        if await self._ensure_context_cache(to_lang):
            config_kwargs['cached_content'] = self.templateCache.name
            
            loggerVals = self.cachedVals.copy()
        else:
            config_kwargs['system_instruction'] = self.chat_system_template.format(to_lang=to_lang)
            loggerVals = {'System Prompt': config_kwargs['system_instruction']}

            # 如果需要先给出示例对话
            # Add chat samples if available
            lang_chat_samples = self.get_chat_sample(to_lang)
            if lang_chat_samples:
                messages=[
                    types.Content(role='user',  parts=[types.Part.from_text(text=lang_chat_samples[0])]),
                    types.Content(role='model', parts=[types.Part.from_text(text=lang_chat_samples[1])])
                ]

                loggerVals['Sample: User'] = lang_chat_samples[0],
                loggerVals['Sample: Model'] = lang_chat_samples[1]


        messages.append(types.Content(role='user',  parts=[types.Part.from_text(text=prompt)]))
        loggerVals['Input'] = prompt

        self.logger.debug(  '-- GPT Prompt --\n' +
                            self.formatLog(loggerVals) +
                            '\n------------'
                        )

        response = await self._generate(
                                                model=self.model,
                                                contents=messages,
                                                config=types.GenerateContentConfig(
                                                            **config_kwargs
                                                        )
                                            )

        try:
            if not hasattr(response, 'usage_metadata') or response.usage_metadata is None:
                self.logger.warning("Response does not contain usage information")
                self.token_count_last = 0
                record_gemini_usage(None, model=self.model, translator="gemini")
            else:
                self.token_count += (response.usage_metadata.prompt_token_count or 0)
                self.token_count_last = (response.usage_metadata.total_token_count or 0)
                record_gemini_usage(response.usage_metadata, model=self.model, translator="gemini")

            response_text = _extract_response_text(response)
            if response_text is None:
                finish_reason = None
                candidates = getattr(response, 'candidates', None) or []
                if candidates:
                    finish_reason = getattr(candidates[0], 'finish_reason', None)
                raise InvalidServerResponse(
                    f"Gemini returned empty translation (blocked by safety filter: {finish_reason or 'empty response'})"
                )

            self.logger.debug(f'-- GPT Response --\n{response_text}')

            return response_text
        except Exception as ex:
            self.logger.error(f"Error in _request_translation: {str(ex)}")
            raise ex



class _GeminiTranslator_json (_CommonGPTTranslator_JSON):
    from .config_gpt import TranslationList
    import json

    """Internal helper class for JSON mode logic"""
    def __init__(self, translator: GeminiTranslator):
        super().__init__(translator)
        self.translator = translator

        # For conveniance: Simplify logger calls:
        self.logger = self.translator.logger 

    def _createContext(self, to_lang: str):
        JSON_Samples=[]
        sysTemplate=self.translator.chat_system_template.format(to_lang=to_lang)

        # Store cached values for printing to logger:
        self.cachedVals={'System Prompt (Cached)': sysTemplate}

        # 如果需要先给出示例对话
        # Add chat samples if available
        lang_JSON_samples = self.translator.get_json_sample(to_lang)
        if lang_JSON_samples:
            JSON_Samples=[
                types.Content(role='user',  parts=[types.Part.from_text(text=lang_JSON_samples[0].model_dump_json())]),
                types.Content(role='model', parts=[types.Part.from_text(text=lang_JSON_samples[1].model_dump_json())]),
            ]

            self.cachedVals['Sample (Cached): User'] = self.ppJSON(lang_JSON_samples[0].model_dump_json())
            self.cachedVals['Sample (Cached): Model'] = self.ppJSON(lang_JSON_samples[1].model_dump_json())

        self.templateCache = self.translator.client.caches.create(model=self.translator.model,
                                                                    config=types.CreateCachedContentConfig(
                                                                        contents=JSON_Samples,
                                                                        system_instruction=sysTemplate,
                                                                        display_name='TranslationCache_JSON',
                                                                        ttl=f'{self.translator._CACHE_TTL}s',
                                                                        ),
                                                                    )
        self.translator.templateCache = self.templateCache

    async def _request_translation(self, to_lang: str, prompt: str) -> str:
        config_kwargs = {
                            'safety_settings': self.translator.safety_settings,
                            'response_mime_type': 'application/json',
                            'response_schema': self.TranslationList,
                            'top_p': self.translator.top_p,
                            'temperature': self.translator.temperature,
                    }

        messages=[]

        # Store values to be printed to logger
        loggerVals={}
        if await self.translator._ensure_context_cache(to_lang):
            config_kwargs['cached_content'] = self.templateCache.name
            loggerVals = self.cachedVals
        else:
            config_kwargs['system_instruction'] = self.translator.chat_system_template.format(to_lang=to_lang)
            loggerVals={'System Prompt': config_kwargs['system_instruction']}

            lang_JSON_samples = self.translator.get_json_sample(to_lang)
            if lang_JSON_samples:
                messages=[
                    types.Content(role='user',  parts=[types.Part.from_text(text=lang_JSON_samples[0].model_dump_json())]),
                    types.Content(role='model', parts=[types.Part.from_text(text=lang_JSON_samples[1].model_dump_json())]),
                ]

            loggerVals['Sample: User'] = lang_JSON_samples[0].model_dump_json(),
            loggerVals['Sample: Model'] = lang_JSON_samples[1].model_dump_json()


        messages.append(types.Content(role='user',  parts=[types.Part.from_text(text=prompt)]))
        
        loggerVals['Input'] = self.ppJSON(prompt)
        self.logger.debug(  '-- GPT Prompt --\n' +
                            self.translator.formatLog(loggerVals) +
                            '\n------------'
                        )
        
        response = await self.translator._generate(model=self.translator.model,
                                                                            contents=messages,
                                                                            config=types.GenerateContentConfig(
                                                                                **config_kwargs
                                                                            )
                                                                        )

        try:
            if not hasattr(response, 'usage_metadata') or response.usage_metadata is None:
                self.logger.warning("Response does not contain usage information")
                self.translator.token_count_last = 0
                record_gemini_usage(None, model=self.translator.model, translator="gemini")
            else:
                self.translator.token_count += (response.usage_metadata.prompt_token_count or 0)
                self.translator.token_count_last = (response.usage_metadata.total_token_count or 0)
                record_gemini_usage(response.usage_metadata, model=self.translator.model, translator="gemini")

            response_text = _extract_response_text(response)
            if response_text is None:
                finish_reason = None
                candidates = getattr(response, 'candidates', None) or []
                if candidates:
                    finish_reason = getattr(candidates[0], 'finish_reason', None)
                raise InvalidServerResponse(
                    f"Gemini returned empty translation (blocked by safety filter: {finish_reason or 'empty response'})"
                )

            self.logger.debug(
                f'-- GPT Response --\n{self.ppJSON(response_text)}\n------------\n'
            )

            return response_text
        except Exception as ex:
            self.logger.error(f"Error in _request_translation: {str(ex)}")
            raise ex
