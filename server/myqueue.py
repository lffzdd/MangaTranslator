import asyncio
import os
from typing import List, Optional

from PIL import Image
from fastapi import HTTPException
from fastapi.requests import Request

from manga_translator import Config
from server.instance import executor_instances
from server.sent_data_internal import NotifyType

class QueueElement:
    req: Request
    image: Image.Image | str
    config: Config

    def __init__(self, req: Request, image: Image.Image, config: Config, length):
        self.req = req
        if length > 10:
            #todo: store image in "upload-cache" folder
            self.image = image
        else:
            self.image = image
        self.config = config

    def get_image(self)-> Image:
        if isinstance(self.image, str):
            return Image.open(self.image)
        else:
            return self.image

    def __del__(self):
        if isinstance(self.image, str):
            os.remove(self.image)

    async def is_client_disconnected(self) -> bool:
        if await self.req.is_disconnected():
            return True
        return False


class BatchQueueElement:
    """Batch translation queue element"""
    req: Request
    images: List[Image.Image]
    config: Config
    batch_size: int

    def __init__(self, req: Request, images: List[Image.Image], config: Config, batch_size: int):
        self.req = req
        self.images = images
        self.config = config
        self.batch_size = batch_size

    async def is_client_disconnected(self) -> bool:
        if await self.req.is_disconnected():
            return True
        return False


class TaskQueue:
    def __init__(self):
        self.queue: List[QueueElement | BatchQueueElement] = []
        self.queue_event: asyncio.Event = asyncio.Event()

    def add_task(self, task: QueueElement | BatchQueueElement):
        self.queue.append(task)

    def get_pos(self, task: QueueElement | BatchQueueElement) -> Optional[int]:
        try:
            return self.queue.index(task)
        except ValueError:
            return None
    async def update_event(self):
        self.queue = [task for task in self.queue if not await task.is_client_disconnected()]
        self.queue_event.set()
        self.queue_event.clear()

    async def remove(self, task: QueueElement | BatchQueueElement):
        self.queue.remove(task)
        await self.update_event()

    async def wait_for_event(self):
        await self.queue_event.wait()

task_queue = TaskQueue()

async def wait_in_queue(task: QueueElement | BatchQueueElement, notify: NotifyType):
    """Get a task position, report it, acquire an executor, run it, and return the result."""
    try:
        while True:
            queue_pos = task_queue.get_pos(task)
            if queue_pos is None:
                if notify:
                    return
                else:
                    raise HTTPException(500, detail="User is no longer connected")  # just for the logs
            if notify:
                notify(3, str(queue_pos).encode('utf-8'))
            if queue_pos < executor_instances.free_executors():
                if await task.is_client_disconnected():
                    await task_queue.update_event()
                    if notify:
                        return
                    else:
                        raise HTTPException(500, detail="User is no longer connected")  # just for the logs

                instance = await executor_instances.find_executor()
                await task_queue.remove(task)
                if notify:
                    notify(4, b"")

                try:
                    # Process batch translation task
                    if isinstance(task, BatchQueueElement):
                        if notify:
                            await instance.sent_batch_stream(task.images, task.config, task.batch_size, notify)
                        else:
                            result = await instance.sent_batch(task.images, task.config, task.batch_size)
                    else:
                        # Process single translation task
                        if notify:
                            await instance.sent_stream(task.image, task.config, notify)
                        else:
                            result = await instance.sent(task.image, task.config)

                    await executor_instances.free_executor(instance)

                    if notify:
                        return
                    else:
                        return result

                except asyncio.CancelledError:
                    # Client disconnected: free the executor before propagating.
                    await executor_instances.free_executor(instance)
                    raise

                except Exception as e:
                    # 确保实例被释放
                    await executor_instances.free_executor(instance)

                    err_str = str(e)
                    # 如果是连接错误，发送友好的错误消息
                    if "Cannot connect to host" in err_str or "Connection refused" in err_str:
                        error_msg = "Translation service is starting up, please wait a moment and try again."
                    elif "429" in err_str or "already being executed" in err_str:
                        # 遭遇上游限流或忙碌时退避 1.5 秒，彻底阻断秒级级联覆灭
                        await asyncio.sleep(1.5)
                        error_msg = f"Translation failed (service busy): {err_str}"
                    else:
                        error_msg = f"Translation failed: {err_str}"

                    if notify:
                        notify(2, error_msg.encode('utf-8'))
                        return
                    else:
                        raise HTTPException(500, detail=error_msg)
            else:
                await task_queue.wait_for_event()

    except asyncio.CancelledError:
        # Task was cancelled while still waiting in queue — remove it so the slot
        # is freed for the next request.
        try:
            if task in task_queue.queue:
                task_queue.queue.remove(task)
                await task_queue.update_event()
        except (ValueError, Exception):
            pass
        raise