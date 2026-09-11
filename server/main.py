import io
import json as jsonlib
import os
import pickle
import secrets
import shutil
import signal
import subprocess
import sys
import collections
import time
import logging
import threading
import re
from argparse import Namespace
import asyncio

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))


from fastapi import FastAPI, Request, HTTPException, Header, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, HTMLResponse, FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pathlib import Path

from manga_translator import Config
from manga_translator.config import Translator
from manga_translator.translators import translator_cache
from server.instance import ExecutorInstance, executor_instances
from server.myqueue import task_queue
from server.request_extraction import get_ctx, while_streaming, TranslateRequest, BatchTranslateRequest, get_batch_ctx
from server.to_json import to_translation, TranslationResponse

LOG_BUFFER = collections.deque(maxlen=1000)

# Initial ready log entry
LOG_BUFFER.append({
    "id": f"{int(time.time() * 1000)}-init",
    "timestamp": time.time(),
    "time": time.strftime("%H:%M:%S"),
    "level": "INFO",
    "logger": "system",
    "message": "漫画翻译服务初始化就绪，底层核心监控终端已就位。",
})

class AppLogHandler(logging.Handler):
    _counter = 0

    def emit(self, record):
        try:
            AppLogHandler._counter += 1
            msg = self.format(record)
            LOG_BUFFER.append({
                "id": f"{int(record.created * 1000)}-{AppLogHandler._counter}",
                "timestamp": record.created,
                "time": time.strftime("%H:%M:%S", time.localtime(record.created)),
                "level": record.levelname,
                "logger": record.name,
                "message": msg,
            })
        except Exception:
            pass

_app_log_handler = AppLogHandler()
_app_log_handler.setFormatter(logging.Formatter("%(message)s"))
_app_log_handler.setLevel(logging.INFO)

logging.getLogger().addHandler(_app_log_handler)
logging.getLogger("manga_translator").addHandler(_app_log_handler)
logging.getLogger("manga-translator").addHandler(_app_log_handler)

app = FastAPI()
nonce = None
DESKTOP_NONCE_HEADER = "X-Manga-Translator-Nonce"

BASE_DIR = Path(__file__).resolve().parent
RESULT_ROOT = (BASE_DIR.parent / "result").resolve()
RESULT_ROOT.mkdir(parents=True, exist_ok=True)


def apply_request_llm_settings(conf: Config) -> None:
    """Apply GUI-supplied LLM settings before creating a cached translator.

    The desktop app is a single-user local service. Clearing the selected
    translator from the cache makes a changed key/model take effect on the
    next request without changing the .env file on disk.
    """
    translator = conf.translator
    name = str(translator.translator)
    if name == str(Translator.deepseek):
        from manga_translator.translators import deepseek as module
        from manga_translator.translators import keys
        keys.DEEPSEEK_API_KEY = module.DEEPSEEK_API_KEY = translator.api_key or ""
        keys.DEEPSEEK_MODEL = module.DEEPSEEK_MODEL = translator.model or "deepseek-chat"
        if translator.temperature is not None:
            module.DeepseekTranslator._custom_temperature = translator.temperature
        if translator.system_prompt is not None:
            module.DeepseekTranslator._custom_system_prompt = translator.system_prompt
        translator_cache.pop(Translator.deepseek, None)
    elif name == str(Translator.gemini):
        from manga_translator.translators import gemini as module
        from manga_translator.translators import keys
        keys.GEMINI_API_KEY = module.GEMINI_API_KEY = translator.api_key or ""
        keys.GEMINI_MODEL = module.GEMINI_MODEL = translator.model or "gemini-flash-latest"
        if translator.temperature is not None:
            module.GeminiTranslator._custom_temperature = translator.temperature
        if translator.system_prompt is not None:
            module.GeminiTranslator._custom_system_prompt = translator.system_prompt
        translator_cache.pop(Translator.gemini, None)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def require_desktop_nonce(request: Request, call_next):
    """Only accept desktop API traffic from the launcher that started us.

    A fixed loopback port can be owned by any local process. The Tauri launcher
    now chooses a free port and gives the UI a per-launch nonce; enforcing it
    here prevents a different local service from impersonating this backend.
    """
    if request.method == "OPTIONS" or nonce is None:
        return await call_next(request)

    request_nonce = request.headers.get(DESKTOP_NONCE_HEADER) or request.headers.get("X-Nonce")
    if request_nonce != nonce:
        return JSONResponse(status_code=401, content={"detail": "Invalid desktop session"})
    return await call_next(request)

# 添加result文件夹静态文件服务
if RESULT_ROOT.exists():
    app.mount("/result", StaticFiles(directory=str(RESULT_ROOT)), name="result")


@app.get("/health", tags=["internal-api"])
async def health():
    if not any(await asyncio.gather(*(instance.is_ready() for instance in executor_instances.list))):
        return JSONResponse(status_code=503, content={"status": "starting", "service": "manga-translator"})
    return {"status": "ok", "service": "manga-translator"}


@app.get("/fonts", tags=["internal-api"])
async def list_fonts():
    """List available fonts in fonts/ directory for frontend selection."""
    fonts_dir = (BASE_DIR.parent / "fonts").resolve()
    result = []
    if fonts_dir.exists():
        for path in sorted(fonts_dir.rglob("*")):
            if path.suffix.lower() in [".ttf", ".otf", ".ttc"]:
                rel_path = path.relative_to(BASE_DIR.parent).as_posix()
                stem = path.stem
                label = stem
                if "ChillRound" in stem:
                    label = "寒蝉圆体 (ChillRound)"
                elif "NotoSansMonoCJK" in stem:
                    label = "思源黑体 (Noto Sans CJK)"
                elif "msyh" in stem:
                    label = "微软雅黑 (MS YaHei)"
                elif "msgothic" in stem:
                    label = "MS Gothic (日文字体)"
                elif "Arial-Unicode" in stem:
                    label = "Arial Unicode (通用标准)"
                elif "anime_ace" in stem:
                    label = "Anime Ace (美漫英文)"
                elif "comic shanns" in stem:
                    label = "Comic Shanns (手写英漫)"

                result.append({
                    "name": label,
                    "filename": path.name,
                    "path": rel_path,
                    "is_default": "ChillRound" in stem,
                })
    return {"fonts": result}


@app.get("/logs", tags=["internal-api"])
async def get_logs(since: float = 0.0, limit: int = 200, level: str = ""):
    """Return in-memory log buffer for real-time frontend monitoring."""
    results = []
    level_filter = level.upper().strip() if level else None
    for entry in LOG_BUFFER:
        if entry["timestamp"] > since:
            if level_filter and entry["level"] != level_filter:
                continue
            results.append(entry)
    if limit > 0 and len(results) > limit:
        results = results[-limit:]
    return {"logs": results, "total": len(LOG_BUFFER)}


@app.delete("/logs", tags=["internal-api"])
async def clear_logs():
    """Clear in-memory log buffer."""
    LOG_BUFFER.clear()
    return {"status": "ok"}


@app.post("/models/status", tags=["internal-api"])
async def model_status(payload: dict):
    instance = await executor_instances.find_executor()
    try:
        return await instance.model_status(payload)
    except Exception as error:
        raise HTTPException(status_code=503, detail=f"本地模型服务尚未就绪：{error}")
    finally:
        await executor_instances.free_executor(instance)


@app.post("/models/download", tags=["internal-api"])
async def model_download(payload: dict):
    async def event_stream():
        instance = await executor_instances.find_executor()
        queue = asyncio.Queue()

        def sender(status: int, data) -> None:
            queue.put_nowait((status, data))

        async def run_download() -> None:
            try:
                await instance.download_model(payload, sender)
            except Exception as error:
                await queue.put((3, str(error).encode("utf-8")))

        task = asyncio.create_task(run_download())
        try:
            while True:
                status, data = await queue.get()
                if status == 1:
                    yield jsonlib.dumps({"type": "progress", "progress": (data or b"").decode("utf-8")}, ensure_ascii=False) + "\n"
                elif status == 0:
                    yield jsonlib.dumps({"type": "done", "status": pickle.loads(data or b"")}, ensure_ascii=False) + "\n"
                    break
                else:
                    yield jsonlib.dumps({"type": "error", "message": (data or b"").decode("utf-8")}, ensure_ascii=False) + "\n"
                    break
            await task
        except Exception as error:
            if not task.done():
                task.cancel()
            yield jsonlib.dumps({"type": "error", "message": str(error)}, ensure_ascii=False) + "\n"
        finally:
            if not task.done():
                task.cancel()
            try:
                await task
            except BaseException:
                pass
            await executor_instances.free_executor(instance)

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


@app.post("/settings/test-credential", tags=["internal-api"])
async def test_credential(payload: dict):
    """Perform a minimal provider request without logging or retaining a Key."""
    provider = str(payload.get("translator", ""))
    api_key = str(payload.get("api_key", ""))
    if not api_key:
        raise HTTPException(400, detail="请选择或输入要测试的 Key")
    if provider == "gemini":
        from google import genai
        try:
            client = genai.Client(api_key=api_key)
            await asyncio.to_thread(lambda: next(iter(client.models.list()), None))
            return {"ok": True, "message": "Gemini Key 验证成功"}
        except Exception as e:
            return JSONResponse(status_code=400, content={"ok": False, "message": f"Gemini 无法验证此 Key: {e}"})
    if provider == "deepseek":
        try:
            import openai
            client = openai.AsyncOpenAI(api_key=api_key, base_url=os.getenv("DEEPSEEK_API_BASE", "https://api.deepseek.com"))
            await client.models.list()
            await client.close()
            return {"ok": True, "message": "DeepSeek Key 验证成功"}
        except Exception as e:
            return JSONResponse(status_code=400, content={"ok": False, "message": f"DeepSeek 无法验证此 Key: {e}"})
    raise HTTPException(400, detail="此供应商暂不支持自动测试")

@app.post("/register", response_description="no response", tags=["internal-api"])
async def register_instance(instance: ExecutorInstance, req: Request, req_nonce: str = Header(alias="X-Nonce")):
    if req_nonce != nonce:
        raise HTTPException(401, detail="Invalid nonce")
    instance.ip = req.client.host
    instance.nonce = req_nonce
    executor_instances.register(instance)

def transform_to_image(ctx):
    # 检查是否使用占位符（在web模式下final.png保存后会设置此标记）
    if hasattr(ctx, 'use_placeholder') and ctx.use_placeholder:
        # ctx.result已经是1x1占位符图片，快速传输
        img_byte_arr = io.BytesIO()
        ctx.result.save(img_byte_arr, format="PNG")
        return img_byte_arr.getvalue()

    # 返回完整的翻译结果
    img_byte_arr = io.BytesIO()
    ctx.result.save(img_byte_arr, format="PNG")
    return img_byte_arr.getvalue()

def transform_to_json(ctx):
    return to_translation(ctx).model_dump_json().encode("utf-8")

def transform_to_bytes(ctx):
    return to_translation(ctx).to_bytes()

@app.post("/translate/json", response_model=TranslationResponse, tags=["api", "json"],response_description="json strucure inspired by the ichigo translator extension")
async def json(req: Request, data: TranslateRequest):
    ctx = await get_ctx(req, data.config, data.image)
    return to_translation(ctx)

@app.post("/translate/bytes", response_class=StreamingResponse, tags=["api", "json"],response_description="custom byte structure for decoding look at examples in 'examples/response.*'")
async def bytes(req: Request, data: TranslateRequest):
    ctx = await get_ctx(req, data.config, data.image)
    return StreamingResponse(content=to_translation(ctx).to_bytes())

@app.post("/translate/image", response_description="the result image", tags=["api", "json"],response_class=StreamingResponse)
async def image(req: Request, data: TranslateRequest) -> StreamingResponse:
    ctx = await get_ctx(req, data.config, data.image)
    img_byte_arr = io.BytesIO()
    ctx.result.save(img_byte_arr, format="PNG")
    img_byte_arr.seek(0)

    return StreamingResponse(img_byte_arr, media_type="image/png")

@app.post("/translate/json/stream", response_class=StreamingResponse,tags=["api", "json"], response_description="A stream over elements with strucure(1byte status, 4 byte size, n byte data) status code are 0,1,2,3,4 0 is result data, 1 is progress report, 2 is error, 3 is waiting queue position, 4 is waiting for translator instance")
async def stream_json(req: Request, data: TranslateRequest) -> StreamingResponse:
    return await while_streaming(req, transform_to_json, data.config, data.image)

@app.post("/translate/bytes/stream", response_class=StreamingResponse, tags=["api", "json"],response_description="A stream over elements with strucure(1byte status, 4 byte size, n byte data) status code are 0,1,2,3,4 0 is result data, 1 is progress report, 2 is error, 3 is waiting queue position, 4 is waiting for translator instance")
async def stream_bytes(req: Request, data: TranslateRequest)-> StreamingResponse:
    return await while_streaming(req, transform_to_bytes,data.config, data.image)

@app.post("/translate/image/stream", response_class=StreamingResponse, tags=["api", "json"], response_description="A stream over elements with strucure(1byte status, 4 byte size, n byte data) status code are 0,1,2,3,4 0 is result data, 1 is progress report, 2 is error, 3 is waiting queue position, 4 is waiting for translator instance")
async def stream_image(req: Request, data: TranslateRequest) -> StreamingResponse:
    return await while_streaming(req, transform_to_image, data.config, data.image)

@app.post("/translate/with-form/json", response_model=TranslationResponse, tags=["api", "form"],response_description="json strucure inspired by the ichigo translator extension")
async def json_form(req: Request, image: UploadFile = File(...), config: str = Form("{}")):
    img = await image.read()
    conf = Config.parse_raw(config)
    ctx = await get_ctx(req, conf, img)
    return to_translation(ctx)

@app.post("/translate/with-form/bytes", response_class=StreamingResponse, tags=["api", "form"],response_description="custom byte structure for decoding look at examples in 'examples/response.*'")
async def bytes_form(req: Request, image: UploadFile = File(...), config: str = Form("{}")):
    img = await image.read()
    conf = Config.parse_raw(config)
    ctx = await get_ctx(req, conf, img)
    return StreamingResponse(content=to_translation(ctx).to_bytes())

@app.post("/translate/with-form/image", response_description="the result image", tags=["api", "form"],response_class=StreamingResponse)
async def image_form(req: Request, image: UploadFile = File(...), config: str = Form("{}")) -> StreamingResponse:
    img = await image.read()
    conf = Config.parse_raw(config)
    ctx = await get_ctx(req, conf, img)
    img_byte_arr = io.BytesIO()
    ctx.result.save(img_byte_arr, format="PNG")
    img_byte_arr.seek(0)

    return StreamingResponse(img_byte_arr, media_type="image/png")

@app.post("/translate/with-form/json/stream", response_class=StreamingResponse, tags=["api", "form"],response_description="A stream over elements with strucure(1byte status, 4 byte size, n byte data) status code are 0,1,2,3,4 0 is result data, 1 is progress report, 2 is error, 3 is waiting queue position, 4 is waiting for translator instance")
async def stream_json_form(req: Request, image: UploadFile = File(...), config: str = Form("{}")) -> StreamingResponse:
    img = await image.read()
    conf = Config.parse_raw(config)
    apply_request_llm_settings(conf)
    # 标记这是Web前端调用，用于占位符优化
    conf._is_web_frontend = True
    return await while_streaming(req, transform_to_json, conf, img)



@app.post("/translate/with-form/bytes/stream", response_class=StreamingResponse,tags=["api", "form"], response_description="A stream over elements with strucure(1byte status, 4 byte size, n byte data) status code are 0,1,2,3,4 0 is result data, 1 is progress report, 2 is error, 3 is waiting queue position, 4 is waiting for translator instance")
async def stream_bytes_form(req: Request, image: UploadFile = File(...), config: str = Form("{}"))-> StreamingResponse:
    img = await image.read()
    conf = Config.parse_raw(config)
    apply_request_llm_settings(conf)
    return await while_streaming(req, transform_to_bytes, conf, img)

@app.post("/translate/with-form/image/stream", response_class=StreamingResponse, tags=["api", "form"], response_description="Standard streaming endpoint - returns complete image data. Suitable for API calls and scripts.")
async def stream_image_form(req: Request, image: UploadFile = File(...), config: str = Form("{}")) -> StreamingResponse:
    """通用流式端点：返回完整图片数据，适用于API调用和comicread脚本"""
    img = await image.read()
    conf = Config.parse_raw(config)
    apply_request_llm_settings(conf)
    logging.info(f"收到单页流式翻译请求 [翻译器: {conf.translator.translator} | 目标语种: {conf.translator.target_lang}]，排队执行中...")
    # 标记为通用模式，不使用占位符优化
    conf._web_frontend_optimized = False
    return await while_streaming(req, transform_to_image, conf, img)

@app.post("/translate/with-form/image/stream/web", response_class=StreamingResponse, tags=["api", "form"], response_description="Web frontend optimized streaming endpoint - uses placeholder optimization for faster response.")
async def stream_image_form_web(req: Request, image: UploadFile = File(...), config: str = Form("{}")) -> StreamingResponse:
    """Web前端专用端点：使用占位符优化，提供极速体验"""
    img = await image.read()
    conf = Config.parse_raw(config)
    apply_request_llm_settings(conf)
    logging.info(f"收到 Web 优化流式翻译请求 [翻译器: {conf.translator.translator}]，排队执行中...")
    # 标记为Web前端优化模式，使用占位符优化
    conf._web_frontend_optimized = True
    return await while_streaming(req, transform_to_image, conf, img)

@app.post("/queue-size", response_model=int, tags=["api", "json"])
async def queue_size() -> int:
    return len(task_queue.queue)


@app.api_route("/result/{folder_name}/final.png", methods=["GET", "HEAD"], tags=["api", "file"])
async def get_result_by_folder(folder_name: str):
    """根据文件夹名称获取翻译结果图片"""
    result_dir = RESULT_ROOT
    if not result_dir.exists():
        raise HTTPException(404, detail="Result directory not found")

    folder_path = result_dir / folder_name
    if not folder_path.exists() or not folder_path.is_dir():
        raise HTTPException(404, detail=f"Folder {folder_name} not found")

    final_png_path = folder_path / "final.png"
    if not final_png_path.exists():
        raise HTTPException(404, detail="final.png not found in folder")

    async def file_iterator():
        with open(final_png_path, "rb") as f:
            yield f.read()

    return StreamingResponse(
        file_iterator(),
        media_type="image/png",
        headers={"Content-Disposition": f"inline; filename=final.png"}
    )

@app.post("/translate/batch/json", response_model=list[TranslationResponse], tags=["api", "json", "batch"])
async def batch_json(req: Request, data: BatchTranslateRequest):
    """Batch translate images and return JSON format results"""
    results = await get_batch_ctx(req, data.config, data.images, data.batch_size)
    return [to_translation(ctx) for ctx in results]

@app.post("/translate/batch/images", response_description="Zip file containing translated images", tags=["api", "batch"])
async def batch_images(req: Request, data: BatchTranslateRequest):
    """Batch translate images and return zip archive containing translated images"""
    import zipfile
    import tempfile
    
    results = await get_batch_ctx(req, data.config, data.images, data.batch_size)
    
    # Create temporary ZIP file
    with tempfile.NamedTemporaryFile(delete=False, suffix='.zip') as tmp_file:
        with zipfile.ZipFile(tmp_file, 'w') as zip_file:
            for i, ctx in enumerate(results):
                if ctx.result:
                    img_byte_arr = io.BytesIO()
                    ctx.result.save(img_byte_arr, format="PNG")
                    zip_file.writestr(f"translated_{i+1}.png", img_byte_arr.getvalue())
        
        # Return ZIP file
        with open(tmp_file.name, 'rb') as f:
            zip_data = f.read()
        
        # Clean up temporary file
        os.unlink(tmp_file.name)
        
        return StreamingResponse(
            io.BytesIO(zip_data),
            media_type="application/zip",
            headers={"Content-Disposition": "attachment; filename=translated_images.zip"}
        )

@app.get("/", response_class=HTMLResponse,tags=["ui"])
async def index() -> HTMLResponse:
    script_directory = Path(__file__).parent
    html_file = script_directory / "index.html"
    html_content = html_file.read_text(encoding="utf-8")
    return HTMLResponse(content=html_content)

@app.get("/manual", response_class=HTMLResponse, tags=["ui"])
async def manual():
    script_directory = Path(__file__).parent
    html_file = script_directory / "manual.html"
    html_content = html_file.read_text(encoding="utf-8")
    return HTMLResponse(content=html_content)

def generate_nonce():
    return secrets.token_hex(16)

def _pipe_proc_logs(proc: subprocess.Popen):
    """Asynchronously capture child process stdout/stderr and feed to LOG_BUFFER."""
    try:
        for line in iter(proc.stdout.readline, ''):
            clean_line = line.rstrip()
            if not clean_line:
                continue
            # Mirror to actual stdout for console view
            sys.stdout.write(clean_line + "\n")
            sys.stdout.flush()

            upper = clean_line.upper()
            if "ERROR" in upper or "TRACEBACK" in upper or "EXCEPTION" in upper or "CRITICAL" in upper:
                level = "ERROR"
            elif "WARN" in upper:
                level = "WARNING"
            elif "DEBUG" in upper:
                level = "DEBUG"
            else:
                level = "INFO"

            logger_name = "engine"
            match = re.search(r'(?:manga[-_]translator\.([a-zA-Z0-9_]+))|\[([a-zA-Z0-9_\-]{2,20})\]', clean_line)
            if match:
                logger_name = match.group(1) or match.group(2) or "engine"

            now = time.time()
            AppLogHandler._counter += 1
            LOG_BUFFER.append({
                "id": f"{int(now * 1000)}-{AppLogHandler._counter}",
                "timestamp": now,
                "time": time.strftime("%H:%M:%S", time.localtime(now)),
                "level": level,
                "logger": logger_name,
                "message": clean_line,
            })
    except Exception:
        pass

def start_translator_client_proc(host: str, port: int, nonce: str, params: Namespace):
    cmds = [
        sys.executable,
        '-u',
        '-m', 'manga_translator',
        'shared',
        '--host', host,
        '--port', str(port),
        '--nonce', nonce,
    ]
    if params.use_gpu:
        cmds.append('--use-gpu')
    if params.use_gpu_limited:
        cmds.append('--use-gpu-limited')
    if params.ignore_errors:
        cmds.append('--ignore-errors')
    if params.verbose:
        cmds.append('--verbose')
    if params.models_ttl:
        cmds.append('--models-ttl=%s' % params.models_ttl)
    if getattr(params, 'model_dir', None):
        cmds.extend(['--model-dir', params.model_dir])
    if getattr(params, 'pre_dict', None):
        cmds.extend(['--pre-dict', params.pre_dict])
    if getattr(params, 'post_dict', None):
        cmds.extend(['--post-dict', params.post_dict])       
    base_path = os.path.dirname(os.path.abspath(__file__))
    parent = os.path.dirname(base_path)
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    proc = subprocess.Popen(
        cmds,
        cwd=parent,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    threading.Thread(target=_pipe_proc_logs, args=(proc,), daemon=True).start()
    executor_instances.register(ExecutorInstance(ip=host, port=port, nonce=nonce))

    def handle_exit_signals(signal, frame):
        proc.terminate()
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_exit_signals)
    signal.signal(signal.SIGTERM, handle_exit_signals)

    return proc

def prepare(args):
    global nonce
    if args.nonce is None:
        nonce = os.getenv('MT_WEB_NONCE', generate_nonce())
    else:
        nonce = args.nonce
    if args.start_instance:
        return start_translator_client_proc(args.host, args.port + 1, nonce, args)
    folder_name= "upload-cache"
    if os.path.exists(folder_name):
        shutil.rmtree(folder_name)
    os.makedirs(folder_name)

@app.post("/simple_execute/translate_batch", tags=["internal-api"])
async def simple_execute_batch(req: Request, data: BatchTranslateRequest):
    """Internal batch translation execution endpoint"""
    # Implementation for batch translation logic
    # Currently returns empty results, actual implementation needs to call batch translator
    from manga_translator import MangaTranslator
    translator = MangaTranslator({'batch_size': data.batch_size})
    
    # Prepare image-config pairs
    images_with_configs = [(img, data.config) for img in data.images]
    
    # Execute batch translation
    results = await translator.translate_batch(images_with_configs, data.batch_size)
    
    return results

@app.post("/execute/translate_batch", tags=["internal-api"])
async def execute_batch_stream(req: Request, data: BatchTranslateRequest):
    """Internal batch translation streaming execution endpoint"""
    # Streaming batch translation implementation
    from manga_translator import MangaTranslator
    translator = MangaTranslator({'batch_size': data.batch_size})
    
    # Prepare image-config pairs
    images_with_configs = [(img, data.config) for img in data.images]
    
    # Execute batch translation (streaming version requires more complex implementation)
    results = await translator.translate_batch(images_with_configs, data.batch_size)
    
    return results

@app.get("/results/list", tags=["api"])
async def list_results():
    """List all result directories"""
    result_dir = RESULT_ROOT
    if not result_dir.exists():
        return {"directories": []}
    
    try:
        directories = []
        for item_path in result_dir.iterdir():
            if item_path.is_dir():
                # Check if final.png exists in this directory
                final_png_path = item_path / "final.png"
                if final_png_path.exists():
                    directories.append(item_path.name)
        return {"directories": directories}
    except Exception as e:
        raise HTTPException(500, detail=f"Error listing results: {str(e)}")

@app.delete("/results/clear", tags=["api"])
async def clear_results():
    """Delete all result directories"""
    result_dir = RESULT_ROOT
    if not result_dir.exists():
        return {"message": "No results directory found"}
    
    try:
        deleted_count = 0
        for item_path in result_dir.iterdir():
            if item_path.is_dir():
                # Check if final.png exists in this directory
                final_png_path = item_path / "final.png"
                if final_png_path.exists():
                    shutil.rmtree(item_path)
                    deleted_count += 1
        
        return {"message": f"Deleted {deleted_count} result directories"}
    except Exception as e:
        raise HTTPException(500, detail=f"Error clearing results: {str(e)}")

@app.delete("/results/{folder_name}", tags=["api"])
async def delete_result(folder_name: str):
    """Delete a specific result directory"""
    result_dir = RESULT_ROOT
    folder_path = result_dir / folder_name
    
    if not folder_path.exists():
        raise HTTPException(404, detail="Result directory not found")
    
    try:
        # Check if final.png exists in this directory
        final_png_path = folder_path / "final.png"
        if not final_png_path.exists():
            raise HTTPException(404, detail="Result file not found")
        
        shutil.rmtree(folder_path)
        return {"message": f"Deleted result directory: {folder_name}"}
    except Exception as e:
        raise HTTPException(500, detail=f"Error deleting result: {str(e)}")

#todo: restart if crash
#todo: cache results
#todo: cleanup cache

if __name__ == '__main__':
    import uvicorn
    from args import parse_arguments

    args = parse_arguments()
    args.start_instance = True
    proc = prepare(args)
    print("Nonce: "+nonce)
    try:
        uvicorn.run(app, host=args.host, port=args.port)
    except Exception:
        if proc:
            proc.terminate()
