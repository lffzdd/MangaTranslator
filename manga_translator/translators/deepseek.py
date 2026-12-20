import re

from ..config import TranslatorConfig

try:
    import openai
except ImportError:
    openai = None
import asyncio
import time
from typing import List
from .common import MissingAPIKeyException, InvalidServerResponse
from .common_gpt import CommonGPTTranslator
from .keys import DEEPSEEK_API_KEY, DEEPSEEK_API_BASE, DEEPSEEK_REASONING_EFFORT, deepseek_model_id
from .tokenizers.token_counters import deepseekTokenCounter
from .usage import record_openai_usage, record_translation_retry, record_translation_split


class DeepseekTranslator(CommonGPTTranslator):
    _INVALID_REPEAT_COUNT = 0  # 现在这个参数没意义了
    _MAX_REQUESTS_PER_MINUTE = 9999  # 无RPM限制
    _TIMEOUT = 90  # 在重试之前等待服务器响应的时间（秒，防止深度推理时误杀重试）
    _RETRY_ATTEMPTS = 3  # 在放弃之前重试错误请求的次数
    _TIMEOUT_RETRY_ATTEMPTS = 3  # 在放弃之前重试超时请求的次数
    _RATELIMIT_RETRY_ATTEMPTS = 3  # 在放弃之前重试速率限制请求的次数

    # 最大令牌数量，用于控制处理的文本长度
    # Maximum token count for controlling the length of text processed
    # 
    # 最大输出长度: 8K
    # MAX OUTPUT TOKENS: 8K
    # -- https://api-docs.deepseek.com/quick_start/pricing
    _MAX_TOKENS = 8000

    # 将每个 prompt 限制为最大输出 tokens 的 50％。
    # （这是一个任意比率，用于解释语言之间的差异。）
    # 
    # Limit each prompt to 50% max output tokens. 
    # (This is an arbitrary ratio to account for variance between languages.)
    _MAX_TOKENS_IN = _MAX_TOKENS // 2

    # 是否返回原始提示，用于控制输出内容
    _RETURN_PROMPT = False

    # 是否包含模板，用于决定是否使用预设的提示模板
    _INCLUDE_TEMPLATE = False

    def __init__(self, check_openai_key=False):
        # CommonGPTTranslator 的初始化
        # CommonGPTTranslator initialization 
        self.model = deepseek_model_id(None)
        _CONFIG_KEY = 'deepseek.' + self.model
        CommonGPTTranslator.__init__(self, config_key=_CONFIG_KEY)

        # Initialize the token counter
        self.tokenizer = deepseekTokenCounter()

        self._current_api_key = openai.api_key or DEEPSEEK_API_KEY or ''
        self.client = openai.AsyncOpenAI(api_key=self._current_api_key or 'dummy', base_url=DEEPSEEK_API_BASE)
        if not self._current_api_key and check_openai_key:
            raise MissingAPIKeyException('未配置 DeepSeek API Key，请在界面的【Key 密码箱】中添加并挂载有效的 API Key。')
            
        self.token_count = 0
        self.token_count_last = 0
        self.config = None

    def _ensure_client(self):
        if not self._current_api_key or self._current_api_key == 'dummy':
            if DEEPSEEK_API_KEY:
                self._current_api_key = DEEPSEEK_API_KEY
                self.client = openai.AsyncOpenAI(api_key=DEEPSEEK_API_KEY, base_url=DEEPSEEK_API_BASE)
            else:
                raise MissingAPIKeyException('未配置 DeepSeek API Key，请在界面的【Key 密码箱】中添加并挂载有效的 API Key。')

    def parse_args(self, args):
        super().parse_args(args)
        req_model = getattr(args, 'model', None)
        if req_model and str(req_model).strip():
            self.model = deepseek_model_id(str(req_model))
        elif not getattr(self, 'model', None):
            self.model = deepseek_model_id(None)

        req_key = getattr(args, 'api_key', None)
        if req_key and str(req_key).strip():
            key_val = str(req_key).strip()
            if self._current_api_key != key_val or self.client is None:
                self._current_api_key = key_val
                self.client = openai.AsyncOpenAI(api_key=key_val, base_url=DEEPSEEK_API_BASE)
        elif not self._current_api_key and DEEPSEEK_API_KEY:
            self._current_api_key = DEEPSEEK_API_KEY
            self.client = openai.AsyncOpenAI(api_key=DEEPSEEK_API_KEY, base_url=DEEPSEEK_API_BASE)

    def count_tokens(self, text: str):
        """
        通过字符估计标记很困难，并且因语言而异:
        - 1 个英文字符 ≈ 0.3 个 token。
        - 1 个中文字符 ≈ 0.6 个 token。
        -- https://api-docs.deepseek.com/zh-cn/quick_start/token_usage
        
        因此：使用 deepseek 的 tokenizer 来准确计算 token 的数量。
        
        Estimating tokens by characters is tricky and varies by language:
        - 1 English character ≈ 0.3 token.
        - 1 Chinese character ≈ 0.6 token.
        -- https://api-docs.deepseek.com/quick_start/token_usage
        
        Thus: Use deepseek's tokenizer to accurately count tokens.
        """
        return self.tokenizer.count_tokens(text)


    def _format_prompt_log(self, to_lang: str, prompt: str) -> str:
        prompt = prompt.strip()  
        if to_lang in self.chat_sample:
            return '\n'.join([
                'System:',
                self.chat_system_template.format(to_lang=to_lang),
                'User:',
                self.chat_sample[to_lang][0],
                'Assistant:',
                self.chat_sample[to_lang][1],
                'User:',
                prompt,
            ])
        else:
            return '\n'.join([
                'System:',
                self.chat_system_template.format(to_lang=to_lang),
                'User:',
                prompt,
            ])

    async def _translate(self, from_lang: str, to_lang: str, queries: List[str]) -> List[str]:  
        self._ensure_client()
        translations = [''] * len(queries)  
        self.logger.debug(f'Temperature: {self.temperature}, TopP: {self.top_p}')  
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
            self.logger.debug(f'-- GPT Prompt{split_prefix} --\n' + self._format_prompt_log(to_lang, prompt))  

            server_error_attempt = 0
            for attempt in range(RETRY_ATTEMPTS):
                if attempt > 0:
                    record_translation_retry()
                try:
                    # Start the translation request with cancellable wait_for timeout handling
                    timeout_attempt = 0
                    while True:
                        timeout_s = self._TIMEOUT + (timeout_attempt * self._TIMEOUT / 2)
                        try:
                            response = await asyncio.wait_for(
                                self._request_translation(to_lang, prompt),
                                timeout=timeout_s,
                            )
                            break
                        except asyncio.TimeoutError:
                            if timeout_attempt >= self._TIMEOUT_RETRY_ATTEMPTS:
                                raise Exception('deepseek servers did not respond quickly enough.')
                            timeout_attempt += 1
                            self.logger.warning(f'Restarting request due to timeout. Attempt: {timeout_attempt}')

                    if response is None or not str(response).strip():
                        raise InvalidServerResponse('Deepseek API returned empty translation content (possibly filtered)')
                    response = str(response)
                    self.logger.debug(f'-- GPT Response{split_prefix} --\n{response}')  

                    # Split response into translations (tolerating malformed `<|7|+>` / `<|3%|>` tags)
                    from .common_gpt import PROMPT_INDEX_TAG_RE, strip_prompt_index_tags
                    new_translations = PROMPT_INDEX_TAG_RE.split(response)
                    
                    # 立即清理每个翻译文本的前后空格
                    # Immediately clean leading and trailing whitespace from each translation text
                    new_translations = [t.strip() for t in new_translations]
                    
                    if new_translations and not new_translations[0].strip():
                        new_translations = new_translations[1:]

                    if len(prompt_queries) == 1 and len(new_translations) == 1 and not PROMPT_INDEX_TAG_RE.match(response.lstrip()):
                        self.logger.warning(f'Single query response does not contain prefix, retrying...(Attempt {attempt + 1})')
                        continue

                    if len(new_translations) < query_size:
                        # Try splitting by newlines instead
                        new_translations = [line for line in re.split(r'\r?\n', response) if line.strip()]

                    if len(new_translations) < query_size:
                        remaining_attempts = RETRY_ATTEMPTS - attempt - 1
                        self.logger.warning(f'Incomplete response, remaining {remaining_attempts} time(s) before splitting the translation.')
                        continue

                    # Trim excess translations and pad if necessary
                    new_translations = new_translations[:query_size] + [''] * (query_size - len(new_translations))
                    # Clean translations by keeping only the content before the first newline
                    new_translations = [t.split('\n')[0].strip() for t in new_translations]
                    # Remove any standard or malformed `<|N|>` prompt markers
                    new_translations = [strip_prompt_index_tags(t) for t in new_translations]  
                    # Check if any translations are empty  
                    if any(not t.strip() for t in new_translations):  
                        self.logger.warning(f'Empty translations detected. Resplitting the batch.') 
                        break  # Exit retry loop and trigger split logic below 

                    # Store the translations in the correct indices  
                    for idx, translation in zip(prompt_query_indices, new_translations):  
                        translations[idx] = translation  

                    # Log progress  
                    self.logger.info(f'Batch translated: {len([t for t in translations if t])}/{len(queries)} completed.')  
                    self.logger.debug(f'Completed translations: {[t if t else queries[i] for i, t in enumerate(translations)]}')        
                    return True  # Successfully translated this batch  
                    
                except openai.APIError:  
                    server_error_attempt += 1
                    if server_error_attempt >= self._RETRY_ATTEMPTS:
                        self.logger.error(
                            'Deepseek encountered a server error, possibly due to high server load. Use a different translator or try again later.')
                        raise
                    self.logger.warning(f'Restarting request due to a server error. Attempt: {server_error_attempt}')
                    await asyncio.sleep(1)
                except Exception as e:  
                    self.logger.error(f'Error during translation attempt: {e}')  
                    if attempt == RETRY_ATTEMPTS - 1:  
                        raise  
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
        prompt_queries = queries  
        prompt_query_indices = list(range(len(queries)))  
        if prompt_queries:
            ok = await translate_batch(prompt_queries, prompt_query_indices)
            if not ok:
                raise InvalidServerResponse('Deepseek failed to translate all queries after retries and splits')

        self.logger.debug(translations)  
        if self.token_count_last:  
            self.logger.info(f'Used {self.token_count_last} tokens (Total: {self.token_count})')  
        return translations

    async def _request_translation(self, to_lang: str, prompt: str) -> str:
        system_message = self.chat_system_template.format(to_lang=to_lang) 
        messages = [  
            {'role': 'system', 'content': system_message},  
        ]  
        lang_chat_samples = self.get_chat_sample(to_lang)
        if lang_chat_samples:
            messages.append({'role': 'user', 'content': lang_chat_samples[0]})
            messages.append({'role': 'assistant', 'content': lang_chat_samples[1]})
        messages.append({"role": "user", "content": prompt})

        kwargs = {
            'model': self.model,
            'messages': messages,
            
            # `max_tokens` only affects output token length. Set to max.
            'max_tokens': self._MAX_TOKENS, 
            
            'temperature': self.temperature,
            'top_p': self.top_p,
        }
        effort = DEEPSEEK_REASONING_EFFORT
        if effort in ('none', 'off', 'disabled', 'false', '0'):
            kwargs['extra_body'] = {'thinking': {'type': 'disabled'}}
        else:
            if effort not in ('low', 'high', 'max'):
                effort = 'low'
            kwargs['reasoning_effort'] = effort
            kwargs['extra_body'] = {'thinking': {'type': 'enabled'}}
        try:
            response = await self.client.beta.chat.completions.parse(**kwargs)
            
            # 添加错误处理和日志
            if not hasattr(response, 'usage') or response.usage is None or getattr(response.usage, 'total_tokens', None) is None:
                self.logger.warning("Response does not contain usage information")
                self.token_count_last = 0
                record_openai_usage(getattr(response, 'usage', None), model=self.model, translator="deepseek")
            else:
                self.token_count += response.usage.total_tokens
                self.token_count_last = response.usage.total_tokens
                record_openai_usage(response.usage, model=self.model, translator="deepseek")
            
            # 获取响应文本
            # Get the response text
            for choice in response.choices:
                if 'text' in choice and choice.text is not None:
                    return choice.text

            # 如果响应中包含推理内容，记录下来
            # Log reasoning content if available
            if not response.choices:
                raise InvalidServerResponse('Empty choices in Deepseek API response')
            reasoning_content = getattr(response.choices[0].message, 'reasoning_content', None)
            if reasoning_content:
                self.logger.debug("-- GPT Reasoning --\n" +
                                str(reasoning_content) +
                                "\n------------------\n"
                            )
                
            # If no response with text is found, return the first response's content (which may be empty)
            # 如果没有找到包含文本的响应，则返回第一个响应的内容（可能为空）
            content = response.choices[0].message.content
            if content is None:
                raise InvalidServerResponse('Empty content in Deepseek API response')
            return content
        
        except Exception as e:
            self.logger.error(f"Error in _request_translation: {str(e)}")
            raise
