"""在单线程 workerd 调度独立异步任务，用实际暂停与唤醒运行原并发断言。"""

import asyncio

from pyodide.ffi import run_sync


class Event:
    def __init__(self):
        self.event = asyncio.Event()

    def wait(self, timeout=None):
        try:
            return run_sync(asyncio.wait_for(self.event.wait(), timeout))
        except TimeoutError:
            return False

    def set(self):
        self.event.set()

    def clear(self):
        self.event.clear()

    def is_set(self):
        return self.event.is_set()


class Barrier:
    def __init__(self, parties):
        self.barrier = asyncio.Barrier(parties)

    def wait(self, timeout=None):
        return run_sync(asyncio.wait_for(self.barrier.wait(), timeout))


class Job:
    def __init__(self, task):
        self.task = task

    def result(self, timeout=None):
        value, error = run_sync(asyncio.wait_for(asyncio.shield(self.task), timeout))
        if error is not None:
            raise error
        return value


class ThreadPoolExecutor:
    def __init__(self, max_workers):
        self.slots = asyncio.Semaphore(max_workers)
        self.tasks = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        run_sync(asyncio.gather(*self.tasks, return_exceptions=True))

    def submit(self, fn, *args, **kwargs):
        async def invoke():
            async with self.slots:
                try:
                    return fn(*args, **kwargs), None
                except Exception as error:
                    return None, error

        task = asyncio.create_task(invoke())
        self.tasks.append(task)
        return Job(task)

    def map(self, fn, items):
        jobs = [self.submit(fn, item) for item in items]
        return [job.result() for job in jobs]
