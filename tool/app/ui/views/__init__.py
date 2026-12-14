"""采集软件页面：采集 / 存储 / 设置 / 日志 四页共用一套外壳。"""

from __future__ import annotations

from . import collection, logs, settings, storage

__all__ = ["collection", "logs", "settings", "storage"]
