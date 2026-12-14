"""事件总线：流水线只发事件，界面订阅。

这样 pipeline 包完全不依赖 UI 框架，可以单独跑命令行或测试。
事件在后台线程产生，UI 侧负责把它转投到主线程
（Pyzed 里是 `pz.post`，见 app/ui/bridge.py）。
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class EventType(str, Enum):
    """流水线事件类型。"""

    LOG = "log"
    STAGE_START = "stage_start"
    STAGE_END = "stage_end"
    PROGRESS = "progress"
    ITEM = "item"
    DONE = "done"
    ERROR = "error"
    #: 一个输入源展开成多条待处理项（Telegram 频道 → 多个文件）。
    #: 界面据此把「一行来源」替换成「一行一套」，用户才看得到到底采了几条。
    PLAN = "plan"
    #: 回填某一条的行资料（coser / 作品 / 角色），采集解析出什么就填什么。
    META = "meta"


class Level(str, Enum):
    DEBUG = "debug"
    INFO = "info"
    WARN = "warn"
    ERROR = "error"
    SUCCESS = "success"


@dataclass
class Event:
    """一条流水线事件。"""

    type: EventType
    payload: dict[str, Any] = field(default_factory=dict)
    level: Level = Level.INFO
    timestamp: float = field(default_factory=time.time)
    #: 归属的输入源（`CollectedItem.origin` 原文）。界面按它把事件路由到表格的某一行；
    #: 空串表示与具体行无关的全局事件（采集前的准备、收尾汇总）。
    source: str = ""

    # --- 便捷构造 ---

    @classmethod
    def log(cls, message: str, level: Level = Level.INFO, *, source: str = "") -> Event:
        return cls(EventType.LOG, {"message": message}, level, source=source)

    @classmethod
    def stage(
        cls, stage: str, label: str, index: int, total: int, *, source: str = ""
    ) -> Event:
        return cls(
            EventType.STAGE_START,
            {"stage": stage, "label": label, "index": index, "total": total},
            source=source,
        )

    @classmethod
    def stage_done(
        cls,
        stage: str,
        ok: bool,
        detail: str = "",
        *,
        skipped: bool = False,
        source: str = "",
    ) -> Event:
        # 跳过与失败必须区分：没配站点/没启用网盘不算出错，
        # 界面上要用空心点而不是红点。
        status = "skip" if skipped else ("ok" if ok else "fail")
        level = Level.SUCCESS if ok else (Level.WARN if skipped else Level.ERROR)
        return cls(
            EventType.STAGE_END,
            {"stage": stage, "ok": ok, "detail": detail, "status": status},
            level,
            source=source,
        )

    @classmethod
    def progress(
        cls, percent: int, stage: str = "", detail: str = "", *, source: str = ""
    ) -> Event:
        return cls(
            EventType.PROGRESS,
            {"percent": percent, "stage": stage, "detail": detail},
            source=source,
        )

    @classmethod
    def item(
        cls, name: str, status: str, detail: str = "", *, source: str = ""
    ) -> Event:
        """某个输入源开始/结束。status: running / ok / fail。"""
        return cls(
            EventType.ITEM,
            {"name": name, "status": status, "detail": detail},
            source=source or name,
        )

    @classmethod
    def error(cls, message: str, stage: str = "", *, source: str = "") -> Event:
        return cls(
            EventType.ERROR, {"message": message, "stage": stage}, Level.ERROR, source=source
        )

    @classmethod
    def done(
        cls, ok: bool, summary: dict[str, Any] | None = None, *, source: str = ""
    ) -> Event:
        return cls(
            EventType.DONE,
            {"ok": ok, "summary": summary or {}},
            Level.SUCCESS if ok else Level.ERROR,
            source=source,
        )

    @classmethod
    def plan(
        cls, parent: str, entries: list[dict[str, Any]]
    ) -> Event:
        """一个来源展开成多条：告诉界面「这一行要拆成这些行」。

        parent 是原来源原文（界面上那一行的 origin），entries 里每项带
        key / name / coser / work / character，界面按 key 建行并路由后续事件。
        """
        return cls(EventType.PLAN, {"parent": parent, "entries": entries})

    @classmethod
    def meta(
        cls, key: str, name: str = "", fields: dict[str, str] | None = None
    ) -> Event:
        """回填一条待处理项的资料，界面据此更新该行的 coser / 作品 / 角色。"""
        return cls(
            EventType.META,
            {"name": name, "fields": dict(fields or {})},
            source=key,
        )


Handler = Callable[[Event], None]


class EventBus:
    """极简发布订阅。线程安全，任一订阅者抛异常不影响其它订阅者。"""

    def __init__(self) -> None:
        self._handlers: list[Handler] = []
        self._lock = threading.Lock()

    def subscribe(self, handler: Handler) -> Callable[[], None]:
        """注册订阅者，返回取消订阅的函数。"""
        with self._lock:
            self._handlers.append(handler)

        def unsubscribe() -> None:
            with self._lock:
                if handler in self._handlers:
                    self._handlers.remove(handler)

        return unsubscribe

    def emit(self, event: Event) -> None:
        with self._lock:
            handlers = list(self._handlers)
        for handler in handlers:
            try:
                handler(event)
            except Exception:  # noqa: BLE001 - 订阅者的错误不能拖垮流水线
                continue

    def clear(self) -> None:
        with self._lock:
            self._handlers.clear()
