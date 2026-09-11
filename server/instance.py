import asyncio
from asyncio import Event, Lock
from typing import List, Optional

import aiohttp
from PIL import Image
from pydantic import BaseModel

from manga_translator import Config
from server.sent_data_internal import fetch_data_stream, fetch_method, fetch_method_stream, NotifyType, fetch_data

class ExecutorInstance(BaseModel):
    ip: str
    port: int
    nonce: Optional[str] = None
    busy: bool = False

    def free_executor(self):
        self.busy = False

    @property
    def headers(self) -> dict:
        return {"X-Nonce": self.nonce} if self.nonce else {}

    async def is_ready(self) -> bool:
        """Check that the shared child is listening before advertising readiness."""
        try:
            timeout = aiohttp.ClientTimeout(total=1)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(f"http://{self.ip}:{self.port}/is_locked", headers=self.headers) as response:
                    return response.status == 200
        except (aiohttp.ClientError, asyncio.TimeoutError):
            return False

    async def sent(self, image: Image, config: Config):
        return await fetch_data("http://"+self.ip+":"+str(self.port)+"/simple_execute/translate", image, config, headers=self.headers)

    async def sent_stream(self, image: Image, config: Config, sender: NotifyType):
        await fetch_data_stream("http://"+self.ip+":"+str(self.port)+"/execute/translate", image, config, sender, headers=self.headers)

    async def sent_batch(self, images: List[Image.Image], config: Config, batch_size: int):
        """发送批量翻译请求"""
        return await fetch_data("http://"+self.ip+":"+str(self.port)+"/simple_execute/translate_batch", 
                               {"images": images, "config": config, "batch_size": batch_size}, headers=self.headers)

    async def sent_batch_stream(self, images: List[Image.Image], config: Config, batch_size: int, sender: NotifyType):
        """发送批量翻译流式请求"""
        await fetch_data_stream("http://"+self.ip+":"+str(self.port)+"/execute/translate_batch",
                               {"images": images, "config": config, "batch_size": batch_size}, config, sender, headers=self.headers)

    async def model_status(self, selection: dict):
        return await fetch_method(
            f"http://{self.ip}:{self.port}/simple_execute/get_model_status",
            selection,
            headers=self.headers,
        )

    async def download_model(self, selection: dict, sender: NotifyType):
        await fetch_method_stream(
            f"http://{self.ip}:{self.port}/execute/download_model",
            selection,
            sender,
            headers=self.headers,
        )

class Executors:
    def __init__(self):
        self.list: List[ExecutorInstance] = []
        self._pool: Optional[asyncio.Queue] = None

    def _get_pool(self) -> asyncio.Queue:
        if self._pool is None:
            self._pool = asyncio.Queue()
            for inst in self.list:
                if not inst.busy:
                    self._pool.put_nowait(inst)
        return self._pool

    def register(self, instance: ExecutorInstance):
        self.list.append(instance)
        if self._pool is not None:
            self._pool.put_nowait(instance)

    def free_executors(self) -> int:
        if self._pool is None:
            return len([item for item in self.list if not item.busy])
        return self._pool.qsize()

    async def find_executor(self) -> ExecutorInstance:
        pool = self._get_pool()
        instance = await pool.get()
        instance.busy = True
        return instance

    async def free_executor(self, instance: ExecutorInstance):
        from server.myqueue import task_queue
        instance.free_executor()
        pool = self._get_pool()
        pool.put_nowait(instance)
        await task_queue.update_event()

executor_instances: Executors = Executors()
