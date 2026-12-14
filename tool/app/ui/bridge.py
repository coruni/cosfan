"""事件桥：后台线程的流水线事件 → UI 线程。

Pyzed 的 `pz.post` 是唯一允许跨线程碰界面的入口。但流水线一秒能刷几十条日志，
逐条 post 会让 UI 线程一直重排 view()。所以这里做一层「攒批」：

    订阅者（工作线程）只往缓冲区里塞，第一次塞的时候 post 一条唤醒消息；
    UI 线程收到后一次性取走整批，处理完再画一次。

缓冲区为空时不会再产生任何消息，界面完全空闲。
"""

from __future__ import annotations

import threading

import pyzed as pz

from ..core.events import Event, EventBus

#: 唤醒消息（App.update 里认这个元组）
WAKE = ("__bridge__",)


class EventBridge:
    """线程安全的攒批缓冲。"""

    def __init__(self, bus: EventBus) -> None:
        self._bus = bus
        self._lock = threading.Lock()
        self._items: list[Event] = []
        self._notified = False
        bus.subscribe(self.push)

    # ---------------------------------------------------------------- 生产端

    def push(self, event: Event) -> None:
        """订阅者：任意线程调用，只做入队 + 必要时唤醒。"""
        with self._lock:
            self._items.append(event)
            need_wake = not self._notified
            self._notified = True
        if not need_wake:
            return
        try:
            pz.post(WAKE)
        except Exception:  # noqa: BLE001 - 窗口未就绪 / 已退出时静默
            with self._lock:
                self._notified = False

    # ---------------------------------------------------------------- 消费端

    def take(self) -> list[Event]:
        """UI 线程调用：取走当前积压的全部事件。"""
        with self._lock:
            items, self._items = self._items, []
            self._notified = False
        return items

    def pending(self) -> bool:
        with self._lock:
            return bool(self._items)


__all__ = ["EventBridge", "WAKE"]
