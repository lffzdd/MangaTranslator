import asyncio
from typing import Optional
import pickle
import io
import secrets

import uvicorn
from fastapi import FastAPI, HTTPException, Path, Request, Response
from pydantic import BaseModel

from starlette.responses import StreamingResponse

from manga_translator import MangaTranslator

SAFE_PICKLE_MODULES = frozenset({
    'builtins',
    'collections',
    'numpy',
    'numpy.core.multiarray',
    'numpy.dtype',
    'manga_translator',
    'manga_translator.utils',
    'manga_translator.utils.generic',
    'manga_translator.config'
})

class RestrictedUnpickler(pickle.Unpickler):
    def find_class(self, module: str, name: str):
        if module in SAFE_PICKLE_MODULES or module.startswith('PIL.'):
            return super().find_class(module, name)
        raise pickle.UnpicklingError(
            f"Deserialization of {module}.{name} is not allowed"
        )


def restricted_loads(data: bytes):
    return RestrictedUnpickler(io.BytesIO(data)).load()

class MethodCall(BaseModel):
    method_name: str
    attributes: bytes





class MangaShare:
    def __init__(self, params: dict = None):
        self.manga = MangaTranslator(params)
        self.host = params.get('host', '127.0.0.1')
        self.port = int(params.get('port', '5003'))
        nonce = params.get('nonce', None)
        if not nonce:
            nonce = secrets.token_hex(16)
        if nonce == "None":
            nonce = None
        self.nonce = nonce

        # each chunk has a structure like this status_code(int/1byte),len(int/4bytes),bytechunk
        # status codes are 0 for result, 1 for progress report, 2 for error
        self.current_progress_queue: Optional[asyncio.Queue] = None
        self.lock = asyncio.Lock()

        async def hook(state: str, finished: bool):
            q = self.current_progress_queue
            if q is not None:
                state_data = state.encode("utf-8")
                progress_data = b'\x01' + len(state_data).to_bytes(4, 'big') + state_data
                await q.put(progress_data)
                await asyncio.sleep(0)

        self.manga.add_progress_hook(hook)

    async def run_method(self, req_queue: asyncio.Queue, method, **attributes):
        try:
            if asyncio.iscoroutinefunction(method):
                result = await method(**attributes)
            else:
                result = method(**attributes)

            # 检查是否使用占位符，如果是则创建最小化的结果对象
            if hasattr(result, 'use_placeholder') and result.use_placeholder:
                # 创建一个最小的Context对象，只包含占位符图片，避免传输大量数据
                from manga_translator import Context
                from PIL import Image
                minimal_result = Context()
                minimal_result.result = Image.new('RGB', (1, 1), color='white')
                minimal_result.use_placeholder = True
                result_bytes = pickle.dumps(minimal_result)
            else:
                result_bytes = pickle.dumps(result)

            encoded_result = b'\x00' + len(result_bytes).to_bytes(4, 'big') + result_bytes
            await req_queue.put(encoded_result)
        except Exception as e:
            err_bytes = str(e).encode("utf-8")
            encoded_result = b'\x02' + len(err_bytes).to_bytes(4, 'big') + err_bytes
            await req_queue.put(encoded_result)

    def check_nonce(self, request: Request):
        if self.nonce:
            nonce = request.headers.get('X-Nonce')
            if nonce != self.nonce:
                raise HTTPException(401, detail="Nonce does not match")

    def get_fn(self, method_name: str):
        if method_name.startswith("__"):
            raise HTTPException(status_code=403, detail="These functions are not allowed to be executed remotely")
        method = getattr(self.manga, method_name, None)
        if not method:
            raise HTTPException(status_code=404, detail="Method not found")
        return method

    async def listen(self, translation_params: dict = None):
        app = FastAPI()

        @app.get("/is_locked")
        async def is_locked():
            if self.lock.locked():
                return {"locked": True}
            return {"locked": False}

        @app.post("/simple_execute/{method_name}")
        async def execute_method(request: Request, method_name: str = Path(...)):
            self.check_nonce(request)
            await self.lock.acquire()
            try:
                method = self.get_fn(method_name)
                attr = restricted_loads(await request.body())
                if asyncio.iscoroutinefunction(method):
                    result = await method(**attr)
                else:
                    result = method(**attr)
                result_bytes = pickle.dumps(result)
                return Response(content=result_bytes, media_type="application/octet-stream")
            except HTTPException:
                raise
            except Exception as e:
                raise HTTPException(status_code=500, detail=str(e))
            finally:
                self.lock.release()

        @app.post("/execute/{method_name}")
        async def execute_method(request: Request, method_name: str = Path(...)):
            self.check_nonce(request)
            await self.lock.acquire()
            try:
                method = self.get_fn(method_name)
                attr = restricted_loads(await request.body())

                # 为每个流式请求分配完全隔离的独立 Queue，彻底消除并发污染
                req_queue = asyncio.Queue()
                self.current_progress_queue = req_queue

                # 根据端点类型决定是否使用占位符优化
                config = attr.get('config')
                self.manga._is_streaming_mode = getattr(config, '_web_frontend_optimized', False) if config else False

                # 启动后台处理任务
                asyncio.create_task(self.run_method(req_queue, method, **attr))

                async def stream_generator():
                    try:
                        while True:
                            progress = await req_queue.get()
                            yield progress
                            if progress[0] != 1:
                                break
                    finally:
                        # 确保在流彻底结束或网络断开时，才释放锁并注销队列
                        if self.current_progress_queue is req_queue:
                            self.current_progress_queue = None
                        self.lock.release()

                return StreamingResponse(stream_generator(), media_type="application/octet-stream")
            except Exception:
                self.current_progress_queue = None
                self.lock.release()
                raise

        config = uvicorn.Config(app, host=self.host, port=self.port)
        server = uvicorn.Server(config)
        await server.serve()
