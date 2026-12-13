"""各功能页面。

每个页面都是一个 CTkFrame，只依赖 controller 暴露的最小接口：
    controller.settings       当前设置
    controller.save_settings() 持久化
    controller.log(msg, level) 写日志
    controller.start_job(...)  启动流水线
    controller.cancel_job()    取消
"""

from .log_page import LogPage
from .pipeline_page import PipelinePage
from .settings_page import SettingsPage
from .storage_page import StoragePage

__all__ = ["LogPage", "PipelinePage", "SettingsPage", "StoragePage"]
