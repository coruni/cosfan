"""流水线各阶段。

每个模块职责单一、互不依赖，可以单独调用与测试：
    sevenzip   7z 解压 / 密码试错 / zstd+lz4 压缩
    cleaner    广告文件清理与文件名规范化
    flatten    目录展平、类别分组、序号重命名
    exif       EXIF 读取 / 定位清除 / 方向纠正（字节级手术，不重编码）
    packer     双段打包（.7z.lz4）
    collector  采集器（本地 / 百度分享 / Telegram / 网页占位）
    telegram   Telegram 文件采集（消息链接 / 频道批量）
    runner     编排器
"""

from .packer import PackResult, output_name, pack, verify
from .runner import STAGES, JobResult, Pipeline, StageOutcome
from .sevenzip import ExtractResult, compress_lz4, compress_zstd, extract, is_encrypted, list_archive

__all__ = [
    "ExtractResult",
    "JobResult",
    "PackResult",
    "Pipeline",
    "STAGES",
    "StageOutcome",
    "compress_lz4",
    "compress_zstd",
    "extract",
    "is_encrypted",
    "list_archive",
    "output_name",
    "pack",
    "verify",
]
