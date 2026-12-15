"""流水线编排：把各阶段串起来，统一发事件、处理取消与错误。

阶段顺序（本地处理到打包为止）：
    采集 → 下载 → 解压 → 清广告 → 展平 → 重命名 → EXIF → 打包

关于「展平」与「重命名」的先后：
    用户描述里是「先重命名再展平」，但直接照做会产生大量重名——
    每个子目录都有 001.jpg，展平到同一目录就会撞车、被追加 (1)(2)。
    所以默认先展平（按类别归位），再在每个类别内重命名，
    这样序号天然连续。需要严格按原顺序时可设 rename_before_flatten=True。

关于 EXIF 为什么放在打包之前：
    打包用的是原图，原图会直接分发给下载者。定位信息、设备型号、软件串
    没有任何作品价值，却会连带泄露拍摄者隐私，所以要在打包前清掉。
"""

from __future__ import annotations

import shutil
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from ..core.config import (
    ARCHIVE_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    AppSettings,
    JobSpec,
    SourceMeta,
    merge_source_meta,
)
from ..core.events import Event, EventBus, Level
from ..core.process import CancelToken, Cancelled
from ..core.proxy import proxy_from_settings, scope_allows
from . import exif as exif_meta
from . import packer
from .cleaner import clean_ads, normalize_names
from .collector import CollectedItem, make_source
from .flatten import flatten, rename_sequence
from .sevenzip import extract

#: 阶段定义：(键, 展示名)
STAGES: list[tuple[str, str]] = [
    ("collect", "采集"),
    ("download", "下载"),
    ("extract", "解压"),
    ("clean", "清理广告"),
    ("flatten", "展平目录"),
    ("rename", "重命名"),
    ("exif", "EXIF 信息"),
    ("pack", "打包"),
]


#: 阶段摘要的展示长度上限。阶段面板只有一行位置，
#: 而 7z 的错误输出动辄十几行，必须压平。
DETAIL_LIMIT = 160


def _one_line(text: str) -> str:
    """把多行详情压成一行短文本。"""
    first = next((line.strip() for line in str(text).splitlines() if line.strip()), "")
    return first[:DETAIL_LIMIT] + ("…" if len(first) > DETAIL_LIMIT else "")


@dataclass
class StageOutcome:
    """单阶段结果。"""

    stage: str
    ok: bool
    detail: str = ""
    skipped: bool = False


@dataclass
class JobResult:
    """整条流水线结果。"""

    ok: bool
    outcomes: list[StageOutcome] = field(default_factory=list)
    archives: list[Path] = field(default_factory=list)
    error: str = ""

    def summary(self) -> str:
        if not self.ok:
            return self.error or "处理失败"
        return f"产出 {len(self.archives)} 个包"


@dataclass
class ItemOutcome:
    """单个采集项的处理产物。"""

    ok: bool = False
    #: 给表格行显示的短结果（产物名或失败原因）
    note: str = ""
    archive: Path | None = None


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
        request_code: Callable[[], str] | None = None,
        request_password: Callable[[], str] | None = None,
    ) -> None:
        self.settings = settings
        self.bus = bus or EventBus()
        self.rename_before_flatten = rename_before_flatten
        self.request_code = request_code
        self.request_password = request_password
        self.cancel = CancelToken()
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

        界面据此把那一行拆成一行一个文件——用户不用等全部采完才知道有几条。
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
                proxy=self._http_proxy(),
                terabox_cookie=self.settings.terabox_cookie,
                retries=self.settings.download_retries,
                request_code=self.request_code,
                request_password=self.request_password,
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
                result.error = "没有下载到文件（检查 Telegram 链接 / 登录状态，详见日志）"
                self._report_missing_sources(spec.sources, items)
                self.bus.emit(Event.done(False, {"reason": result.error}))
                return result

            # 采集会静默丢掉无效的来源（路径不存在、链接失效），
            # 表格里那些行必须显式标失败，否则永远停在「采集中」。
            self._report_missing_sources(spec.sources, items)

            self._progress(100, "collect", f"{len(items)} 项")

            archives: list[Path] = []

            for index, item in enumerate(items, start=1):
                self.cancel.raise_if_cancelled()
                # 行 key 用用户填的原文，采集项名字反而是从路径推出来的，
                # 两者可能不同（如压缩包 xxx.7z 的 name 是 xxx）。
                # 频道展开出的每个文件有自己的 row_key，事件才能落到各自那一行。
                self._source = item.row_key or item.origin or item.name
                # 手填资料优先；采集器解析出的名称作为兜底。
                # 展开出来的行是运行中才有的，只能现查。
                meta = merge_source_meta(
                    spec.meta_for(item.row_key, item.origin, item.name),
                    item.meta,
                )
                if item.row_key:
                    # 展开时只有占位名，解析完才拿到真名，先回填到表格。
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

        展开成多条的来源（频道）另算：清单里列了、items 里没有的，
        说明那个文件在采集阶段就失败了，同样要落到它自己那一行。
        """
        seen = {item.origin for item in items if item.origin}
        for source in requested:
            text = source.strip()
            if not text or text in seen:
                continue
            if text in self._expanded:
                # 这一行已经被拆成多行，整体上报会指向一个不存在的行
                continue
            self.bus.emit(
                Event.item(text, "fail", "采集未产出内容（链接无效或未下载到文件）", source=text)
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
                    "采集失败（文件下载出错，详见日志）",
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
        """处理一个采集项：下载 → 解压 → 清理 → 展平/重命名 → EXIF → 打包。"""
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

        # ---------------- 清理中间产物
        if self.settings.cleanup_after_pack:
            shutil.rmtree(work_dir, ignore_errors=True)

        outcome.ok = True
        outcome.note = packed.archive.name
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

    def _make_baidu_storage(self):
        """分享下载需要一个已授权的百度盘实例。"""
        for account in self.settings.storages:
            if account.kind == "baidu" and account.enabled:
                try:
                    storage = create_storage(account, proxy=self._http_proxy())
                    storage.check()
                    return storage
                except Exception:  # noqa: BLE001
                    return None
        return None

    def _http_proxy(self) -> dict[str, str]:
        """普通 HTTP 请求用的代理映射。

        只有「全部网络请求」范围且类型不是 MTProxy 时才生效——
        MTProxy 是 Telegram 专用协议，requests 用不了。
        """
        spec = proxy_from_settings(self.settings)
        if not spec.enabled or spec.is_mtproxy:
            return {}
        if not scope_allows(self.settings.proxy_scope, "http"):
            return {}
        return spec.requests_proxies()
