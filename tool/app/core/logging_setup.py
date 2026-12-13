"""日志：写文件 + 推事件总线。

GUI 里没有控制台，出问题只能靠日志文件定位。
"""

from __future__ import annotations

import logging
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

from .config import CONFIG_DIR
from .events import Event, EventBus, Level

LOG_DIR = CONFIG_DIR / "logs"
LOG_FILE = LOG_DIR / "tool.log"

_LEVEL_MAP = {
    logging.DEBUG: Level.DEBUG,
    logging.INFO: Level.INFO,
    logging.WARNING: Level.WARN,
    logging.ERROR: Level.ERROR,
    logging.CRITICAL: Level.ERROR,
}


class EventBusHandler(logging.Handler):
    """把日志记录同时推到事件总线，供界面实时显示。"""

    def __init__(self, bus: EventBus) -> None:
        super().__init__()
        self._bus = bus

    def emit(self, record: logging.LogRecord) -> None:
        try:
            message = record.getMessage()
            if record.exc_info:
                message = f"{message}\n{logging.Formatter().formatException(record.exc_info)}"
            self._bus.emit(Event.log(message, _LEVEL_MAP.get(record.levelno, Level.INFO)))
        except Exception:  # noqa: BLE001 - 日志自身不能抛
            pass


_configured = False


def setup_logging(bus: EventBus | None = None, *, level: int = logging.INFO) -> logging.Logger:
    """初始化根日志。重复调用安全。"""
    global _configured
    logger = logging.getLogger("tool")
    if _configured:
        return logger

    LOG_DIR.mkdir(parents=True, exist_ok=True)

    formatter = logging.Formatter(
        "%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    file_handler = RotatingFileHandler(
        LOG_FILE,
        maxBytes=5 * 1024 * 1024,
        backupCount=3,
        encoding="utf-8",
    )
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)

    # 有控制台时也输出一份（命令行 / 开发调试）
    if sys.stderr is not None:
        stream = logging.StreamHandler(sys.stderr)
        stream.setFormatter(formatter)
        logger.addHandler(stream)

    if bus is not None:
        bus_handler = EventBusHandler(bus)
        bus_handler.setFormatter(formatter)
        logger.addHandler(bus_handler)

    logger.setLevel(level)
    logger.propagate = False
    _configured = True
    return logger


def get_logger(name: str = "tool") -> logging.Logger:
    return logging.getLogger(name)
