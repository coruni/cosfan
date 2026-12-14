"""任务配置模型与持久化。

配置分两层：
    AppSettings    全局设置（输出目录、密码本、广告规则、网盘凭据），存成 JSON
    JobSpec        单次任务（要处理的资源），由界面组装后交给流水线

所有路径都用 str 存，跨平台读写 JSON 时不会有 Path 序列化问题。
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

IS_WINDOWS = os.name == "nt"

#: tool/ 根目录（本文件位于 tool/app/core/）
TOOL_ROOT = Path(__file__).resolve().parents[2]

#: 全局配置文件位置：优先 tool/config/，不可写时回退用户目录
def _config_dir() -> Path:
    candidate = TOOL_ROOT / "config"
    try:
        candidate.mkdir(parents=True, exist_ok=True)
        probe = candidate / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return candidate
    except OSError:
        fallback = Path.home() / ".cosfan-tool"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


CONFIG_DIR = _config_dir()
CONFIG_FILE = CONFIG_DIR / "settings.json"
STATE_DIR = CONFIG_DIR / "state"

#: 「一行来源展开成多条」时，行标识的拼法：`原来源::编号`。
#: pipeline 造 key、界面拆 key，两边必须用同一个分隔符。
ROW_KEY_SEPARATOR = "::"

#: 打包产物的默认类型文件夹名。展平时这些目录作为「类别」保留，不再继续压平。
DEFAULT_KEEP_DIRS = ["视频", "自拍", "套图", "写真", "图片", "动图", "GIF", "视频合集"]

#: 常见广告文件/目录的默认清理规则（子串匹配，不区分大小写）
DEFAULT_AD_PATTERNS = [
    "广告",
    "推广",
    "加群",
    "扫码",
    "公众号",
    "更多资源",
    "更多福利",
    "最新地址",
    "发布页",
    "防走失",
    "永久域名",
    "请勿相信",
    "免费下载",
    "收藏本站",
    ".url",
    "desktop.ini",
    "Thumbs.db",
    ".DS_Store",
    "说明.txt",
    "必看.txt",
]

#: 各类资源里可能出现的图片/视频扩展名
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif", ".heic", ".tif", ".tiff"}
VIDEO_EXTENSIONS = {".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".ts", ".m4v", ".webm", ".rmvb", ".mpg", ".mpeg"}

#: 视为压缩包，解压阶段需要继续递归处理
ARCHIVE_EXTENSIONS = {".7z", ".zip", ".rar", ".tar", ".gz", ".bz2", ".xz", ".lz4", ".zst", ".tgz"}


@dataclass
class StorageAccount:
    """一个可上传的目标存储。

    kind: baidu / onedrive / sharepoint / quark / aliyun
    credentials: 各家所需的密钥（access_token、refresh_token、cookie 等）
    """

    kind: str
    display_name: str
    enabled: bool = False
    remote_dir: str = "/"
    credentials: dict[str, str] = field(default_factory=dict)

    def masked(self) -> str:
        """脱敏展示，避免界面上把 token 全露出来。"""
        if not self.credentials:
            return "未配置"
        keys = list(self.credentials)
        return f"{len(keys)} 项凭据"


@dataclass
class AppSettings:
    """全局设置。"""

    # 工作目录：下载、解压、打包都在这里进行
    work_dir: str = str(TOOL_ROOT / "work")
    # 成品输出目录
    output_dir: str = str(TOOL_ROOT / "output")

    # 界面主题：dark / light
    theme: str = "dark"

    # 解压密码试错列表（按顺序尝试，命中即停）
    password_list: list[str] = field(default_factory=list)

    # 打包密码（7z 加密口令）
    archive_password: str = ""
    # 是否加密文件名（-mhe=on），开启后连目录树都看不到
    encrypt_header: bool = True
    # zstd 压缩等级
    zstd_level: int = 12
    # lz4 压缩等级（7z 的 lz4 编解码器只支持有限等级）
    lz4_level: int = 12

    # 广告清理规则（子串，不区分大小写）；为空则用默认
    ad_patterns: list[str] = field(default_factory=lambda: list(DEFAULT_AD_PATTERNS))
    # 清理广告后是否删除空目录
    prune_empty_dirs: bool = True

    # 展平时保留的类别目录名
    keep_dirs: list[str] = field(default_factory=lambda: list(DEFAULT_KEEP_DIRS))
    # 展平时文件放错类别时的兜底目录名
    fallback_category: str = "其他"

    # 重命名与展平的先后。默认先展平再重命名，序号才会连续；
    # 置 True 则严格按用户原始描述的顺序执行（可能产生 (1)(2) 后缀）。
    rename_before_flatten: bool = False

    # 重命名序号补零位数
    rename_padding: int = 3

    # 上传目标列表
    storages: list[StorageAccount] = field(default_factory=list)

    # ---- AVIF 预览图 ----
    # 打包用原图，站点预览用 avif，两者互不影响
    avif_enabled: bool = True
    # 长边上限（等比缩放，不放大）
    avif_max_size: int = 1920
    # 恒定质量（0-63，越小越清晰也越大）
    avif_crf: int = 30
    # libaom 速度档（0 最慢 8 最快，6 是质量/速度的平衡点）
    avif_speed: int = 6
    avif_workers: int = 4

    # ---- 站点 ----
    site_enabled: bool = True
    site_base_url: str = ""
    # 与站点 configs 表的 ingest_token 一致
    site_token: str = ""
    # True 直接发布，False 存草稿
    site_auto_publish: bool = True
    # 解析不出 coser 时的兜底分类（站点已有则复用，不会重复建）
    site_default_category: str = "综合"
    site_nsfw: bool = True
    # 上传图片的并发数
    site_upload_workers: int = 3
    # 文章标题/正文模板，留空用内置规则
    site_title_template: str = ""
    site_content_template: str = ""

    # ---- EXIF 元数据 ----
    # strip 全部清除 / gps 只清定位 / keep 原样保留（只统计）
    # 原图走字节级手术，不重新编码，画质不变
    exif_mode: str = "strip"
    # 站点预览图一律清除元数据（公开图片不该带 GPS 与设备指纹）
    exif_strip_preview: bool = True
    # 按 EXIF 方向纠正预览图，否则手机竖拍会在站点上横躺
    exif_rotate: bool = True

    # ---- galleryepic 图站采集 ----
    # galleryepic.com 只是域名导航页，真实站点在这些备用域名上
    galleryepic_base_url: str = "https://galleryepic.xyz"
    galleryepic_locale: str = "zh"
    # 每个 coser / 列表输入最多往后翻几页（0 = 一直翻到末页）
    galleryepic_max_pages: int = 1
    # 每个输入最多展开几套作品（0 = 不限制）
    galleryepic_max_items: int = 10
    # 采集与发布顺序：
    #   reverse 先圈定范围（网站顺序，新→旧），再按旧→新 依次采集发布，
    #           最新的一套最后写入站点——旧的不会盖住新的（默认）
    #   oldest  从最大页数开始，逐页往前翻（页内也倒着取），天然 旧→新，
    #           适合把全站补齐（条数上限截掉的是最新那几套）
    #   forward 完全按网站顺序（新→旧）
    galleryepic_order: str = "reverse"
    # 下载方式：
    #   auto  有缓存链接用网盘；可交互时要求粘贴链接；无人值守时退回 CDN 预览图
    #   link  只用 TeraBox/PikPak 链接（原图）
    #   cdn   只下载公开 CDN 的 1200×800 AVIF 预览图（完全免验证）
    galleryepic_download_mode: str = "auto"
    # TeraBox 可选 Cookie（ndus）；匿名下载被拒时填
    galleryepic_terabox_cookie: str = ""
    # 手填的站点 Cookie（含 cf_clearance）。留着可跳过开浏览器这一步
    galleryepic_cookie: str = ""
    # 遇到 Cloudflare 人机验证时，用真实浏览器（CDP）过一遍再采集
    galleryepic_cdp_enabled: bool = True
    # 调试端口：已有开了调试端口的浏览器会直接复用
    galleryepic_cdp_port: int = 9222
    # auto 优先 Chrome、其次 Edge；也可以固定成 chrome / edge
    galleryepic_cdp_browser: str = "auto"
    galleryepic_reuse_link_cache: bool = True
    galleryepic_link_cache_hours: int = 24
    galleryepic_skip_downloaded: bool = True

    # ---- 分享 ----
    # 是否要求永久链接
    share_permanent: bool = True
    # 自定义提取码，留空让网盘自动生成
    share_password: str = ""
    # 用哪个网盘建分享，留空则用第一个启用的存储
    share_platform: str = ""

    # 并发与重试
    download_retries: int = 3
    upload_retries: int = 3
    chunk_size_mb: int = 8

    # 打包完成后是否删除中间产物
    cleanup_after_pack: bool = True

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["storages"] = [asdict(s) for s in self.storages]
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AppSettings:
        known = {f for f in cls.__dataclass_fields__}
        payload = {k: v for k, v in data.items() if k in known}

        raw_storages = payload.pop("storages", []) or []
        settings = cls(**payload)
        settings.storages = [
            StorageAccount(
                kind=item.get("kind", ""),
                display_name=item.get("display_name", ""),
                enabled=bool(item.get("enabled", False)),
                remote_dir=item.get("remote_dir", "/"),
                credentials=dict(item.get("credentials", {}) or {}),
            )
            for item in raw_storages
            if isinstance(item, dict) and item.get("kind")
        ]
        return settings


def load_settings() -> AppSettings:
    """读配置；文件损坏时返回默认值而不是崩溃。"""
    try:
        raw = CONFIG_FILE.read_text(encoding="utf-8")
        return AppSettings.from_dict(json.loads(raw))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return AppSettings()


def save_settings(settings: AppSettings) -> None:
    """原子写：先写临时文件再替换，避免中途崩溃留下半个 JSON。"""
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    temp = CONFIG_FILE.with_suffix(".json.tmp")
    temp.write_text(
        json.dumps(settings.to_dict(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    temp.replace(CONFIG_FILE)


@dataclass
class SourceMeta:
    """单个输入源的手动填写资料（覆盖从资源名解析的结果）。

    名称留空表示仍按资源名自动解析；资料字段只在该实体需要新建、
    或站点上对应字段为空时才会被写入（由站点端决定，不覆盖已有内容）。
    """

    coser: str = ""
    coser_avatar: str = ""
    coser_background: str = ""
    coser_description: str = ""
    work: str = ""
    character: str = ""
    character_description: str = ""
    character_background: str = ""
    character_avatar: str = ""

    def publish_fields(self) -> dict[str, str]:
        """转成 /api/ingest/article 的 profile 字段（只保留非空项）。"""
        mapping = {
            "coserAvatar": self.coser_avatar,
            "coserBackground": self.coser_background,
            "coserDescription": self.coser_description,
            "characterDescription": self.character_description,
            "characterBackground": self.character_background,
            "characterAvatar": self.character_avatar,
        }
        return {key: value.strip() for key, value in mapping.items() if value.strip()}


def merge_source_meta(
    manual: SourceMeta | None, derived: Mapping[str, str] | None
) -> SourceMeta | None:
    """把采集器从源站解析出的名称与用户手填资料合并。

    手填优先、逐字段覆盖；采集器只提供 coser / 作品 / 角色三个名称，
    头像、背景、简介这些资料字段仍然只来自界面，避免把源站的预览图
    当成正式资料写进站点。两边都没有内容时返回 None。
    """
    values = {
        key: str((derived or {}).get(key, "")).strip()
        for key in ("coser", "work", "character")
    }
    if manual is None and not any(values.values()):
        return None

    def pick(key: str) -> str:
        if manual is not None:
            value = str(getattr(manual, key, "")).strip()
            if value:
                return value
        return values[key]

    merged = SourceMeta(
        coser=pick("coser"),
        work=pick("work"),
        character=pick("character"),
        coser_avatar=manual.coser_avatar if manual else "",
        coser_background=manual.coser_background if manual else "",
        coser_description=manual.coser_description if manual else "",
        character_description=manual.character_description if manual else "",
        character_background=manual.character_background if manual else "",
        character_avatar=manual.character_avatar if manual else "",
    )
    if not any(
        str(getattr(merged, name) or "").strip()
        for name in merged.__dataclass_fields__
    ):
        return None
    return merged


@dataclass
class JobSpec:
    """一次处理任务。

    sources 可以是：
      - 本地目录 / 文件路径
      - 网盘分享链接（配合 share_password）
    """

    sources: list[str] = field(default_factory=list)
    share_password: str = ""
    # 覆盖全局设置里的打包密码（留空则用全局）
    archive_password: str = ""
    # 按来源原文（CollectedItem.origin）索引的手动填写资料
    overrides: dict[str, SourceMeta] = field(default_factory=dict)
    # 运行中按行标识现查资料（图站展开成多行后，每行只有运行时才存在）。
    # 返回 None 表示这一行没填，回退到 overrides / 采集结果。
    override_of: Callable[[str], "SourceMeta | None"] | None = None

    def meta_for(self, *keys: str) -> SourceMeta | None:
        """按「行标识 → 来源原文 → 采集名」顺序取手填资料。"""
        for key in keys:
            if not key:
                continue
            if self.override_of is not None:
                try:
                    found = self.override_of(key)
                except Exception:  # noqa: BLE001 - 查资料失败不能拖垮流水线
                    found = None
                if found is not None:
                    return found
            found = self.overrides.get(key)
            if found is not None:
                return found
        return None

    @property
    def is_empty(self) -> bool:
        return not any(s.strip() for s in self.sources)
