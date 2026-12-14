"""流水线编排：把各阶段串起来，统一发事件、处理取消与错误。

阶段顺序：
    采集 → 下载 → 解压 → 清广告 → 展平 → 重命名 → EXIF
        → 打包 → 转 AVIF → 上传图片 → 编写文章 → 上传网盘 → 分享链接 → 发布文章

关于「展平」与「重命名」的先后：
    用户描述里是「先重命名再展平」，但直接照做会产生大量重名——
    每个子目录都有 001.jpg，展平到同一目录就会撞车、被追加 (1)(2)。
    所以默认先展平（按类别归位），再在每个类别内重命名，
    这样序号天然连续。需要严格按原顺序时可设 rename_before_flatten=True。

关于 EXIF 为什么放在打包之前：
    打包用的是原图，原图会直接分发给下载者。定位信息、设备型号、软件串
    没有任何作品价值，却会连带泄露拍摄者隐私，所以要在打包前清掉；
    预览图那一侧由 AVIF 阶段单独保证（``-map_metadata -1`` + 方向纠正）。

关于站点三个阶段为什么分开：
    「编写文章」只负责生成标题/摘要/分类角色，此时还没有分享链接；
    「分享链接」拿到永久链接后，由「发布文章」把链接填进下载项再提交。
    这样即使分享失败，文章仍能发出去（只是暂时没有下载入口）。

关于发布顺序：
    单项处理是严格串行的，处理顺序就是发布顺序。图站采集默认按
    旧→新 排列，于是最新的作品最后写入站点；站点按 createdAt 倒序
    展示，最新的才会排在前面，不会被先发布的旧作品盖住。
"""

from __future__ import annotations

import shutil
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path

from ..core.config import (
    ARCHIVE_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    AppSettings,
    JobSpec,
    SourceMeta,
    StorageAccount,
    merge_source_meta,
)
from ..core.events import Event, EventBus, Level
from ..core.process import CancelToken, Cancelled
from ..netdisk import ShareLink, StorageAuthError, StorageError, create as create_storage
from ..site.article import ArticleDraft, build_draft
from ..site.client import SiteAuthError, SiteClient, SiteError
from . import exif as exif_meta
from . import packer
from .avif import compress_to_avif
from .cleaner import clean_ads, normalize_names
from .collector import CollectedItem, make_source
from .flatten import flatten, rename_sequence
from .sevenzip import extract

#: 阶段定义：(键, 展示名)
STAGES: list[tuple[str, str]] = [
    ("collect", "采集"),
    ("download", "网盘下载"),
    ("extract", "解压"),
    ("clean", "清理广告"),
    ("flatten", "展平目录"),
    ("rename", "重命名"),
    ("exif", "EXIF 信息"),
    ("pack", "打包"),
    ("avif", "转换 AVIF"),
    ("upload_site", "上传图片"),
    ("write_article", "编写文章"),
    ("upload", "上传网盘"),
    ("share", "分享链接"),
    ("publish", "发布文章"),
]


#: 阶段摘要的展示长度上限。阶段面板只有一行位置，
#: 而 7z 的错误输出动辄十几行，必须压平。
DETAIL_LIMIT = 160


def _one_line(text: str) -> str:
    """把多行详情压成一行短文本。"""
    first = next((line.strip() for line in str(text).splitlines() if line.strip()), "")
    return first[:DETAIL_LIMIT] + ("…" if len(first) > DETAIL_LIMIT else "")


def _is_auto_source(text: str) -> bool:
    """图站「从最新一页开始」的触发值：它不是作品，不该在表格里占位。"""
    # 延迟导入，避免 runner 在 collector 之前把 requests 等重依赖拉起来
    from .galleryepic import AUTO_SOURCE

    return str(text).strip() == AUTO_SOURCE


@dataclass
class StageOutcome:
    """单阶段结果。"""

    stage: str
    ok: bool
    detail: str = ""
    skipped: bool = False


@dataclass
class UploadedTarget:
    """一个已上传的目标，留着给分享阶段用。"""

    account: StorageAccount
    label: str
    remote_path: str


@dataclass
class JobResult:
    """整条流水线结果。"""

    ok: bool
    outcomes: list[StageOutcome] = field(default_factory=list)
    archives: list[Path] = field(default_factory=list)
    uploads: list[str] = field(default_factory=list)
    articles: list[str] = field(default_factory=list)
    error: str = ""

    def summary(self) -> str:
        if not self.ok:
            return self.error or "处理失败"
        parts = [f"产出 {len(self.archives)} 个包"]
        if self.uploads:
            parts.append(f"上传 {len(self.uploads)} 处")
        if self.articles:
            parts.append(f"发布 {len(self.articles)} 篇")
        return "，".join(parts)


@dataclass
class ItemOutcome:
    """单个采集项的处理产物。"""

    ok: bool = False
    #: 给表格行显示的短结果（产物名或失败原因）
    note: str = ""
    archive: Path | None = None
    avif_dir: Path | None = None
    image_urls: list[str] = field(default_factory=list)
    draft: ArticleDraft | None = None
    link: ShareLink | None = None
    article_url: str = ""
    uploads: list[UploadedTarget] = field(default_factory=list)


class Pipeline:
    """执行一次完整处理。

    设计上不持有 UI 引用，只通过 EventBus 汇报进度，
    因此可以单独在命令行 / 测试里跑。
    """

    def __init__(
        self,
        settings: AppSettings,
        bus: EventBus | None = None,
        *,
        rename_before_flatten: bool = False,
        request_link: Callable[..., str] | None = None,
        interactive: bool = True,
    ) -> None:
        self.settings = settings
        self.bus = bus or EventBus()
        self.rename_before_flatten = rename_before_flatten
        #: 图站下载页过验证后，向用户索要网盘链接的回调（CLI 输入 / GUI 弹窗）
        self.request_link = request_link
        #: 是否允许交互（无人值守的 CLI 为 False，auto 模式会退回 CDN 预览图）
        self.interactive = interactive
        self.cancel = CancelToken()
        self._site: SiteClient | None = None
        #: 当前正在处理的输入源（CollectedItem.origin）。
        #: 所有阶段/进度/日志事件都会带上它，界面据此把状态落到表格对应行。
        self._source: str = ""
        #: 采集阶段展开出来的待处理清单（一行来源 → 多套作品），
        #: 收尾时用来给「列了但没采到」的条目补失败终态。
        self._planned: list[dict[str, str]] = []
        #: 已经展开成多行的来源原文。这些来源不再按整行报错，
        #: 失败会落到具体那一套作品的行上。
        self._expanded: set[str] = set()

    # ---------------------------------------------------------------- 事件

    def _log(self, message: str, level: Level = Level.INFO) -> None:
        self.bus.emit(Event.log(message, level, source=self._source))

    def _stage_start(self, key: str) -> None:
        index = next((i for i, (k, _) in enumerate(STAGES) if k == key), 0)
        label = dict(STAGES).get(key, key)
        self.bus.emit(Event.stage(key, label, index + 1, len(STAGES), source=self._source))

    def _stage_end(
        self, key: str, ok: bool, detail: str = "", *, skipped: bool = False
    ) -> None:
        self.bus.emit(
            Event.stage_done(
                key, ok, _one_line(detail), skipped=skipped, source=self._source
            )
        )

    def _skip(self, key: str, reason: str) -> None:
        """跳过某个阶段：不算失败，界面上打空心点。"""
        self._stage_end(key, True, reason, skipped=True)

    def _on_plan(self, parent: str, entries: list[dict[str, str]]) -> None:
        """采集器把「一行来源展开成多条」的清单交过来。

        界面据此把那一行拆成一行一套——用户不用等全部采完才知道有几条，
        也不会只看到一个「图站最新列表（自动）」的黑盒。
        """
        entries = [dict(entry) for entry in entries if entry.get("key")]
        if not entries:
            return
        self._planned.extend(entries)
        self._expanded.add(parent)
        self.bus.emit(Event.plan(parent, entries))

    def _progress(self, percent: int, stage: str = "", detail: str = "") -> None:
        self.bus.emit(Event.progress(percent, stage, detail, source=self._source))

    # ---------------------------------------------------------------- 主流程

    def run(self, spec: JobSpec, *, source_kind: str = "local") -> JobResult:
        """执行完整流水线。"""
        result = JobResult(ok=False)
        self._planned = []
        self._expanded = set()
        work_root = Path(self.settings.work_dir).expanduser()
        output_root = Path(self.settings.output_dir).expanduser()
        work_root.mkdir(parents=True, exist_ok=True)
        output_root.mkdir(parents=True, exist_ok=True)

        try:
            # ---------------- 采集
            self._stage_start("collect")
            source = make_source(
                source_kind,
                download_dir=work_root / "download",
                cookie=self._credential("baidu", "cookie"),
                storage=self._make_baidu_storage(),
                settings=self.settings,
                request_link=self.request_link,
                interactive=self.interactive,
            )
            items = source.fetch(
                spec.sources,
                password=spec.share_password,
                cancel=self.cancel,
                on_log=self._log,
                on_progress=lambda percent, detail: self._progress(
                    percent, "collect", detail
                ),
                on_plan=self._on_plan,
            )
            self._stage_end("collect", bool(items), f"采集到 {len(items)} 项")
            if not items:
                result.error = (
                    "图站没有取到作品：列表页可能被人机验证拦住（详见日志）"
                    if source_kind == "galleryepic"
                    else "没有可处理的内容（检查路径或链接）"
                )
                self._report_missing_sources(spec.sources, items)
                self.bus.emit(Event.done(False, {"reason": result.error}))
                return result

            # 采集会静默丢掉无效的来源（路径不存在、链接失效），
            # 表格里那些行必须显式标失败，否则永远停在「采集中」。
            self._report_missing_sources(spec.sources, items)

            self._progress(100, "collect", f"{len(items)} 项")

            archives: list[Path] = []
            uploads: list[str] = []
            articles: list[str] = []

            for index, item in enumerate(items, start=1):
                self.cancel.raise_if_cancelled()
                # 行 key 用用户填的原文，采集项名字反而是从路径推出来的，
                # 两者可能不同（如压缩包 xxx.7z 的 name 是 xxx）。
                # 图站展开出的每套作品有自己的 row_key，事件才能落到各自那一行。
                self._source = item.row_key or item.origin or item.name
                # 手填资料优先；图站采集器解析出的 coser/作品/角色作为兜底
                # 手填优先：图站展开出来的行是运行中才有的，只能现查
                meta = merge_source_meta(
                    spec.meta_for(item.row_key, item.origin, item.name),
                    item.meta,
                )
                if item.row_key:
                    # 展开时只有「作品 #id」占位名，详情页解析完才拿到真名，
                    # 先把资料回填到表格，用户就知道这一行是哪一套。
                    self.bus.emit(
                        Event.meta(
                            item.row_key,
                            item.name,
                            {key: value for key, value in (item.meta or {}).items() if value},
                        )
                    )
                self._log(f"—— 处理第 {index}/{len(items)} 项: {item.name} ——", Level.INFO)
                self.bus.emit(Event.item(item.name, "running", source=self._source))
                try:
                    outcome = self._process_item(item, work_root, output_root, meta)
                    if outcome.archive:
                        archives.append(outcome.archive)
                    uploads.extend(f"{t.label}:{t.remote_path}" for t in outcome.uploads)
                    if outcome.article_url:
                        articles.append(outcome.article_url)
                    self.bus.emit(
                        Event.item(
                            item.name,
                            "ok" if outcome.ok else "fail",
                            outcome.note,
                            source=self._source,
                        )
                    )
                except Cancelled:
                    self.bus.emit(Event.item(item.name, "fail", "已取消", source=self._source))
                    raise
                except Exception as exc:  # noqa: BLE001 - 单项失败不影响其它项
                    self._log(f"处理失败 {item.name}: {exc}", Level.ERROR)
                    self.bus.emit(Event.error(str(exc), "process"))
                    self.bus.emit(
                        Event.item(item.name, "fail", _one_line(exc), source=self._source)
                    )

            self._source = ""

            result.archives = archives
            result.uploads = uploads
            result.articles = articles
            result.ok = bool(archives)
            if not archives:
                result.error = "所有项目处理失败，详见日志"

        except Cancelled:
            result.error = "已取消"
            self._log("用户取消了任务", Level.WARN)
        except Exception as exc:  # noqa: BLE001
            result.error = str(exc)
            self._log(f"流水线异常: {exc}", Level.ERROR)
            self.bus.emit(Event.error(str(exc)))

        self.bus.emit(Event.done(result.ok, {"summary": result.summary(), "error": result.error}))
        return result

    # ---------------------------------------------------------------- 单项处理

    def _report_missing_sources(
        self, requested: list[str], items: list[CollectedItem]
    ) -> None:
        """把「填了但没采到东西」的来源标成失败。

        采集器对无效路径/失效链接只会写一行日志然后跳过，不发事件。
        表格里这些行会一直停在「采集中」，必须在这里补齐终态。

        展开成多条的来源（图站）另算：清单里列了、items 里没有的，
        说明这一套在采集阶段就失败了，同样要落到它自己那一行。
        """
        seen = {item.origin for item in items if item.origin}
        for source in requested:
            text = source.strip()
            if not text or text in seen:
                continue
            if text in self._expanded:
                # 这一行已经被拆成多行，整体上报会指向一个不存在的行
                continue
            if _is_auto_source(text):
                # 「最新列表」不是一件作品，表格里根本没有它那一行；
                # 失败原因只能写到状态与日志里，不能再造一行假来源。
                self._log(
                    "图站最新列表没取到作品：列表页可能被人机验证拦住，"
                    "到 设置 → 图站 点「打开浏览器验证」后再试一次",
                    Level.WARN,
                )
                continue
            self.bus.emit(
                Event.item(text, "fail", "采集未产出内容（路径或链接无效）", source=text)
            )

        collected = {item.row_key for item in items if item.row_key}
        for entry in self._planned:
            key = str(entry.get("key") or "")
            if not key or key in collected:
                continue
            self.bus.emit(
                Event.item(
                    str(entry.get("name") or ""),
                    "fail",
                    "采集失败（详情页或下载出错，详见日志）",
                    source=key,
                )
            )

    def _process_item(
        self,
        item: CollectedItem,
        work_root: Path,
        output_root: Path,
        meta: SourceMeta | None = None,
    ) -> ItemOutcome:
        """处理一个采集项，跑完全部 13 个阶段。"""
        outcome = ItemOutcome()

        if item.local_path is None:
            self._log(f"跳过（无本地路径）: {item.name}", Level.WARN)
            outcome.note = "无本地路径"
            return outcome

        # ---------------- 下载（分享链接场景已在采集阶段落地，这里兜底跳过）
        self._stage_start("download")
        path = Path(item.local_path)
        if not path.exists():
            self._stage_end("download", False, "文件不存在")
            outcome.note = "文件不存在"
            return outcome
        self._stage_end("download", True, "已在本地")
        self._progress(100, "download")

        # ---------------- 解压
        self._stage_start("extract")
        work_dir = work_root / "extract" / item.name
        if work_dir.exists():
            shutil.rmtree(work_dir, ignore_errors=True)
        work_dir.mkdir(parents=True, exist_ok=True)

        content_root = self._prepare_content(path, work_dir)
        if content_root is None:
            self._stage_end("extract", False, "解压失败")
            outcome.note = "解压失败"
            return outcome
        self._stage_end("extract", True, f"内容位于 {content_root.name}")
        self._progress(100, "extract")

        # ---------------- 清广告
        self._stage_start("clean")
        report = clean_ads(
            content_root,
            self.settings.ad_patterns,
            prune_empty_dirs=self.settings.prune_empty_dirs,
            on_log=self._log,
        )
        normalize_names(content_root, on_log=self._log)
        self._stage_end("clean", True, report.summary())
        self._progress(100, "clean")

        # ---------------- 展平 / 重命名（顺序可切换）
        if self.rename_before_flatten:
            self._rename_stage(content_root)
            self._flatten_stage(content_root)
        else:
            self._flatten_stage(content_root)
            self._rename_stage(content_root)

        image_count, video_count = self._count_media(content_root)

        # ---------------- EXIF：清掉定位/设备信息，顺带报告拍摄信息
        self._exif_stage(content_root)

        # ---------------- 打包
        self._stage_start("pack")
        password = item.meta.get("password") or self._archive_password()
        packed = packer.pack(
            content_root,
            output_dir=output_root,
            # 用采集项的名字而不是解压后的顶层目录名：
            # 压缩包里的目录常叫「新建文件夹」「1」之类的，产物应当沿用作品名。
            name=item.name,
            password=password,
            encrypt_header=self.settings.encrypt_header,
            zstd_level=self.settings.zstd_level,
            lz4_level=self.settings.lz4_level,
            cancel=self.cancel,
            on_stage=lambda s: self._log(s),
            on_progress=lambda p: self._progress(p, "pack"),
            on_log=self._log,
        )
        self._stage_end("pack", packed.ok, packed.summary())
        if not packed.ok or packed.archive is None:
            # 阶段面板只有一行摘要，完整原因必须进日志，否则界面看不出为什么失败
            self._log(f"打包失败: {packed.message or '未知原因'}", Level.ERROR)
            self.bus.emit(Event.error(packed.message or "打包失败", "pack"))
            outcome.note = packed.message or "打包失败"
            return outcome

        outcome.archive = packed.archive
        self._progress(100, "pack", packed.summary())

        # ---------------- 转 AVIF
        outcome.avif_dir = self._avif_stage(content_root, work_root, item.name)

        # ---------------- 上传图片到站点
        outcome.image_urls = self._upload_images_stage(outcome.avif_dir)

        # ---------------- 编写文章（生成草稿，此时还没有分享链接）
        outcome.draft = self._write_article_stage(
            item.name,
            image_count=len(outcome.image_urls) or image_count,
            video_count=video_count,
            meta=meta,
        )

        # ---------------- 上传网盘
        outcome.uploads = self._upload(packed.archive)

        # ---------------- 分享链接
        outcome.link = self._share_stage(outcome.uploads)

        # ---------------- 发布文章
        outcome.article_url = self._publish_stage(outcome)

        # ---------------- 清理中间产物
        if self.settings.cleanup_after_pack:
            shutil.rmtree(work_dir, ignore_errors=True)

        outcome.ok = True
        # 说明列要能直接回答「这条发出去了没有」：只写包名看不出发布结果
        outcome.note = (
            f"{packed.archive.name} · 已发布"
            if outcome.article_url
            else packed.archive.name
        )
        return outcome

    # ---------------------------------------------------------------- 子阶段

    def _flatten_stage(self, content_root: Path) -> None:
        self._stage_start("flatten")
        report = flatten(
            content_root,
            keep_dirs=self.settings.keep_dirs,
            fallback_category=self.settings.fallback_category,
            on_log=self._log,
        )
        self._stage_end("flatten", True, report.summary())
        self._progress(100, "flatten")

    def _rename_stage(self, content_root: Path) -> None:
        self._stage_start("rename")
        counts = rename_sequence(
            content_root,
            padding=self.settings.rename_padding,
            extensions=IMAGE_EXTENSIONS | VIDEO_EXTENSIONS,
            on_log=self._log,
        )
        total = sum(counts.values())
        self._stage_end("rename", True, f"重命名 {total} 个文件")
        self._progress(100, "rename")

    @staticmethod
    def _count_media(root: Path) -> tuple[int, int]:
        """统计图片与视频数量，用于文章摘要。"""
        images = videos = 0
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            suffix = path.suffix.lower()
            if suffix in IMAGE_EXTENSIONS:
                images += 1
            elif suffix in VIDEO_EXTENSIONS:
                videos += 1
        return images, videos

    def _exif_stage(self, content_root: Path) -> None:
        """处理原图的 EXIF：清定位/元数据，并把拍摄信息记进日志。

        默认「全部清除」——下载包里带着拍摄者 GPS 和机型没有意义，
        只增加泄露面。偏好留存机型/时间的，可以在设置里改成「只清定位」
        或「原样保留」。
        """
        self._stage_start("exif")
        mode = str(getattr(self.settings, "exif_mode", "strip") or "strip").strip().lower()
        if mode not in exif_meta.MODE_KEYS:
            mode = "strip"

        report = exif_meta.process_tree(
            content_root,
            mode=mode,
            cancel=self.cancel,
            on_log=self._log,
            on_progress=lambda done, total: self._progress(
                int(done / max(1, total) * 100), "exif", f"{done}/{total} 张"
            ),
        )

        if mode == "keep":
            self._skip("exif", report.summary())
        else:
            self._stage_end("exif", True, report.summary())
        if report.gps and mode != "keep":
            self._log(f"已移除 {report.gps} 张图的定位信息", Level.SUCCESS)
        dates = sorted(value for value in report.taken if value)
        if dates:
            self._log(f"拍摄时间 {dates[0]} → {dates[-1]}")

    def _avif_stage(self, content_root: Path, work_root: Path, name: str) -> Path | None:
        """把图片压成 avif，输出到 work/avif/<名字>。"""
        self._stage_start("avif")
        if not self.settings.avif_enabled:
            self._skip("avif", "已关闭")
            return None
        # avif 的唯一用途就是传站点；站点没配好就别白烧 CPU
        if not self._site_ready():
            self._skip("avif", "未配置站点，跳过预览图")
            return None

        avif_dir = work_root / "avif" / name
        result = compress_to_avif(
            content_root,
            avif_dir,
            max_size=self.settings.avif_max_size,
            crf=self.settings.avif_crf,
            speed=self.settings.avif_speed,
            workers=self.settings.avif_workers,
            rotate=bool(getattr(self.settings, "exif_rotate", True)),
            strip_metadata=bool(getattr(self.settings, "exif_strip_preview", True)),
            cancel=self.cancel,
            on_progress=lambda done, total: self._progress(
                int(done / max(1, total) * 100), "avif", f"{done}/{total} 张"
            ),
            on_log=self._log,
        )
        self._stage_end("avif", result.ok, result.summary())
        if not result.ok:
            self._log(f"AVIF 转换未成功: {result.message}", Level.WARN)
            return None
        self._progress(100, "avif", result.summary())
        return avif_dir

    def _upload_images_stage(self, avif_dir: Path | None) -> list[str]:
        """把 avif 图片上传到站点，返回站点 URL 列表。"""
        self._stage_start("upload_site")

        if avif_dir is None or not avif_dir.exists():
            self._skip("upload_site", "没有可上传的图片")
            return []

        client = self._site_client()
        if client is None:
            self._skip("upload_site", "未配置站点")
            return []

        files = sorted(
            (p for p in avif_dir.rglob("*") if p.is_file()),
            key=lambda p: str(p.relative_to(avif_dir)).lower(),
        )
        if not files:
            self._skip("upload_site", "没有可上传的图片")
            return []

        workers = max(1, min(int(self.settings.site_upload_workers), 8))
        uploaded: dict[Path, str] = {}
        failures = 0
        done = 0
        total = len(files)

        def upload_one(path: Path) -> str:
            return client.upload_image(path)

        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(upload_one, path): path for path in files}
            for future in as_completed(futures):
                path = futures[future]
                done += 1
                try:
                    uploaded[path] = future.result()
                except (SiteError, OSError) as exc:
                    failures += 1
                    self._log(f"图片上传失败 {path.name}: {exc}", Level.WARN)
                self._progress(int(done / total * 100), "upload_site", f"{done}/{total} 张")

        # 并发完成顺序是乱的，图集顺序必须按文件名重排，
        # 否则文章里的图片会前后颠倒。
        urls = [uploaded[path] for path in files if path in uploaded]

        if not urls:
            self._stage_end("upload_site", False, f"{failures} 张全部上传失败")
            return []

        self._stage_end(
            "upload_site",
            True,
            f"上传 {len(urls)} 张" + (f"，{failures} 张失败" if failures else ""),
        )
        return urls

    def _write_article_stage(
        self,
        name: str,
        *,
        image_count: int,
        video_count: int,
        meta: SourceMeta | None = None,
    ) -> ArticleDraft | None:
        self._stage_start("write_article")
        draft = build_draft(
            name,
            image_count=image_count,
            video_count=video_count,
            default_category=self.settings.site_default_category,
            title_template=self.settings.site_title_template,
            content_template=self.settings.site_content_template,
            nsfw=self.settings.site_nsfw,
            coser_override=meta.coser if meta else "",
            work_override=meta.work if meta else "",
            character_override=meta.character if meta else "",
        )
        if meta:
            draft.profile = meta.publish_fields()

        if not self._site_ready():
            self._skip("write_article", f"草稿：{draft.title}")
            return None

        provided = (
            sum(1 for value in (meta.coser, meta.work, meta.character) if value.strip())
            if meta
            else 0
        )
        found = min(3, (draft.parts.filled if draft.parts else 0) + provided)
        detail = f"{draft.title}"
        if found < 2:
            detail += "（要素不足，靠兜底分类）"
        self._stage_end("write_article", True, detail)
        self._progress(100, "write_article", draft.title)
        overrides = [
            label
            for label, value in (
                ("coser", meta.coser if meta else ""),
                ("作品", meta.work if meta else ""),
                ("角色", meta.character if meta else ""),
            )
            if value.strip()
        ]
        self._log(
            f"文章草稿：标题「{draft.title}」"
            f"｜coser「{draft.coser or '—'}」"
            f"｜作品「{draft.work or '—'}」"
            f"｜角色「{draft.character or '—'}」"
            + (f"（覆盖/来源：{'/'.join(overrides)}）" if overrides else ""),
            Level.INFO,
        )
        if draft.profile:
            self._log(f"随文章提交实体资料：{'、'.join(draft.profile)}", Level.DEBUG)
        return draft

    def _share_stage(self, targets: list[UploadedTarget]) -> ShareLink | None:
        self._stage_start("share")

        if not targets:
            self._skip("share", "没有已上传的文件")
            return None

        platform = self.settings.share_platform.strip().lower()
        chosen = next((t for t in targets if t.account.kind == platform), None) if platform else None
        chosen = chosen or targets[0]

        adapter = None
        try:
            adapter = create_storage(
                chosen.account,
                chunk_size_mb=self.settings.chunk_size_mb,
                retries=self.settings.upload_retries,
            )
            adapter.check()
            link = adapter.create_share(
                chosen.remote_path,
                permanent=self.settings.share_permanent,
                password=self.settings.share_password,
            )
        except StorageAuthError as exc:
            self._stage_end("share", False, f"鉴权失败: {exc}")
            self._log(f"创建分享失败（鉴权）: {exc}", Level.ERROR)
            return None
        except StorageError as exc:
            self._stage_end("share", False, str(exc))
            self._log(f"{chosen.label} 创建分享失败: {exc}", Level.WARN)
            return None
        except Exception as exc:  # noqa: BLE001
            self._stage_end("share", False, str(exc))
            self._log(f"创建分享异常: {exc}", Level.ERROR)
            return None
        finally:
            if adapter is not None:
                adapter.close()

        self._stage_end("share", True, f"{link.summary()} {link.url}")
        self._log(f"分享链接: {link.url}" + (f" 提取码 {link.extraction_code}" if link.extraction_code else ""), Level.SUCCESS)
        return link

    def _publish_stage(self, outcome: ItemOutcome) -> str:
        self._stage_start("publish")

        if outcome.draft is None:
            self._skip("publish", "未生成草稿")
            return ""
        if not outcome.image_urls:
            self._skip("publish", "没有可用的图片")
            return ""

        client = self._site_client()
        if client is None:
            self._skip("publish", "未配置站点")
            return ""

        downloads: list[dict] = []
        if outcome.link is not None:
            downloads.append(
                {
                    "type": outcome.link.platform or "pan",
                    "url": outcome.link.url,
                    "extractionCode": outcome.link.extraction_code or outcome.link.password,
                }
            )

        draft = outcome.draft
        payload = {
            "title": draft.title,
            "summary": draft.summary,
            "content": draft.content,
            "coser": draft.coser,
            "work": draft.work,
            "character": draft.character,
            # 手动填写的头像 / 背景 / 角色简介；站点只补空字段
            **draft.profile,
            "tags": draft.tags,
            "type": "mixed",
            "isNsfw": self.settings.site_nsfw,
            "status": "PUBLISHED" if self.settings.site_auto_publish else "DRAFT",
            "cover": outcome.image_urls[0] if outcome.image_urls else "",
            "images": outcome.image_urls,
            "downloads": downloads,
        }

        try:
            result = client.publish(payload)
        except SiteAuthError as exc:
            self._stage_end("publish", False, f"鉴权失败: {exc}")
            self._log(f"发布失败（鉴权）: {exc}", Level.ERROR)
            return ""
        except SiteError as exc:
            self._stage_end("publish", False, str(exc))
            self._log(f"发布失败: {exc}", Level.ERROR)
            return ""

        reused = [k for k, v in result.entities.items() if v == "reused"]
        action = "已发布" if self.settings.site_auto_publish else "已存草稿"
        detail = f"#{result.article_id} {action}"
        if reused:
            detail += f"，复用 {('/'.join(reused))}"
        self._stage_end("publish", True, detail)
        self._log(
            f"文章{action}: {client.base_url}{result.url}"
            + (f"（复用已有实体：{'、'.join(reused)}）" if reused else "（新建了分类/作品/角色）"),
            Level.SUCCESS,
        )
        return result.url

    # ---------------------------------------------------------------- 站点

    def _site_ready(self) -> bool:
        return bool(
            self.settings.site_enabled
            and self.settings.site_base_url.strip()
            and self.settings.site_token.strip()
        )

    def _site_client(self) -> SiteClient | None:
        """惰性创建站点客户端；配置不全时返回 None（阶段标记为跳过）。"""
        if self._site is not None:
            return self._site
        if not self._site_ready():
            return None
        try:
            self._site = SiteClient(self.settings.site_base_url, self.settings.site_token)
        except SiteError as exc:
            self._log(f"站点客户端初始化失败: {exc}", Level.WARN)
            return None
        return self._site

    # ---------------------------------------------------------------- 上传

    def _upload(self, archive: Path) -> list[UploadedTarget]:
        """上传到所有启用的存储。"""
        targets = [s for s in self.settings.storages if s.enabled]
        if not targets:
            self._skip("upload", "未启用任何存储")
            return []

        self._stage_start("upload")
        successes: list[UploadedTarget] = []

        for account in targets:
            self.cancel.raise_if_cancelled()
            try:
                adapter = create_storage(
                    account,
                    chunk_size_mb=self.settings.chunk_size_mb,
                    retries=self.settings.upload_retries,
                )
                adapter.check()
                self._log(f"开始上传到 {account.display_name or adapter.label}")
                report = adapter.upload(
                    archive,
                    cancel=self.cancel,
                    on_progress=lambda p, d: self._progress(p, "upload", f"{adapter.label} {d}"),
                    on_log=self._log,
                )
                adapter.close()

                if report.ok:
                    successes.append(
                        UploadedTarget(
                            account=account,
                            label=adapter.label,
                            remote_path=report.remote_path or archive.name,
                        )
                    )
                    self._log(f"{adapter.label} 上传成功", Level.SUCCESS)
                else:
                    self._log(f"{adapter.label} 上传失败: {report.message}", Level.ERROR)

            except StorageAuthError as exc:
                self._log(f"{account.display_name} 鉴权失败: {exc}", Level.ERROR)
            except StorageError as exc:
                self._log(f"{account.display_name} 上传出错: {exc}", Level.ERROR)
            except Exception as exc:  # noqa: BLE001
                self._log(f"{account.display_name} 未知错误: {exc}", Level.ERROR)

        self._stage_end("upload", bool(successes), f"成功 {len(successes)}/{len(targets)}")
        self._progress(100, "upload")
        return successes

    # ---------------------------------------------------------------- 辅助

    def _prepare_content(self, path: Path, work_dir: Path) -> Path | None:
        """把输入整理成「一个内容根目录」。

        - 目录：直接作为内容根
        - 压缩包：解压后，若解压出单个顶层目录则用它，否则用解压目录本身
        """
        if path.is_dir():
            return path
        if path.suffix.lower() in ARCHIVE_EXTENSIONS or packer.OUTPUT_SUFFIX in path.name.lower():
            result = extract(
                path,
                work_dir,
                self.settings.password_list,
                cancel=self.cancel,
                on_progress=lambda p: self._progress(p, "extract"),
                on_log=self._log,
            )
            if not result.ok:
                self._log(f"解压失败: {result.message}", Level.ERROR)
                return None
            if result.password_used:
                self._log(f"使用密码解压成功: {result.password_used}", Level.SUCCESS)
            return self._single_root(work_dir)

        # 其它文件类型不做处理，直接当作「已就绪内容」的单文件目录
        self._log(f"不支持的文件类型，跳过: {path.name}", Level.WARN)
        return None

    @staticmethod
    def _single_root(directory: Path) -> Path:
        """解压结果若只有一个顶层目录，就以它为根，避免多包一层。"""
        children = [p for p in directory.iterdir() if p.name != "__MACOSX"]
        dirs = [p for p in children if p.is_dir()]
        files = [p for p in children if p.is_file()]
        if len(dirs) == 1 and not files:
            return dirs[0]
        return directory

    def _archive_password(self) -> str:
        return self.settings.archive_password

    def _credential(self, kind: str, key: str) -> str:
        for account in self.settings.storages:
            if account.kind == kind:
                return account.credentials.get(key, "")
        return ""

    def _make_baidu_storage(self):
        """分享下载需要一个已授权的百度盘实例。"""
        for account in self.settings.storages:
            if account.kind == "baidu" and account.enabled:
                try:
                    storage = create_storage(account)
                    storage.check()
                    return storage
                except Exception:  # noqa: BLE001
                    return None
        return None
