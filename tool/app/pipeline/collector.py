"""采集阶段：把「源」统一成待处理的本地路径或网盘分享链接。

用户说源站待定，所以这里只定义接口 + 三个默认实现：
    LocalSource       直接给本地文件/目录
    BaiduShareSource  给百度分享链接（走转存 + 下载）
    WebSource         给网页地址（留待接具体源站，先抛未实现）

以后接了具体源站，只要实现 SourceAdapter.fetch() 返回本地路径即可，
流水线其余部分无需改动。
"""

from __future__ import annotations

import abc
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from ..core.process import CancelToken


@dataclass
class CollectedItem:
    """采集结果：一个待处理单元。"""

    #: 展示名（通常就是作品名）
    name: str
    #: 本地路径（目录或压缩包）；分享链接方式下为下载后的路径
    local_path: Path | None = None
    #: 原始来源（链接 / 文件路径），仅用于日志与去重
    origin: str = ""
    #: 采集阶段附加的元信息（标题、来源站等）
    meta: dict[str, str] = field(default_factory=dict)
    #: 界面行标识：一个来源展开成多条时（频道 → 多个文件），
    #: 用它把事件路由到各自的表格行。空表示与 origin 共用一行。
    row_key: str = ""


#: 展开预告的回调：(原来源原文, entries)。
#: entries 每项含 key / name / id / detail_url，界面按 key 建行并路由后续事件。
PlanCallback = Callable[[str, "list[dict[str, str]]"], None]


class SourceAdapter(abc.ABC):
    """采集器接口。"""

    kind: str = ""
    label: str = ""

    def __init__(self, **options: object) -> None:
        self.options = options

    @abc.abstractmethod
    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        """把源转成 CollectedItem 列表。

        on_progress 是可选的 (百分比, 说明)；本地与网盘分享采集用不上，
        Telegram 采集在下载大文件时用它回报进度。

        on_plan 是可选的展开预告：一个来源会分出多条时，先把这个清单交出去，
        界面才能立刻显示「一共几条」，而不是等全部采完才看到结果。
        """


class LocalSource(SourceAdapter):
    """本地路径：直接透传。"""

    kind = "local"
    label = "本地文件"

    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        items: list[CollectedItem] = []
        for source in sources:
            text = source.strip()
            if not text:
                continue
            path = Path(text).expanduser()
            if not path.exists():
                if on_log:
                    on_log(f"路径不存在，跳过: {path}")
                continue
            items.append(CollectedItem(name=path.stem if path.is_file() else path.name, local_path=path, origin=text))
        return items


class BaiduShareSource(SourceAdapter):
    """百度分享链接：转存到自己的网盘后下载到工作目录。

    因为需要已授权的 BaiduStorage 与 Cookie，构造时传入。
    """

    kind = "baidu_share"
    label = "百度分享链接"

    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        from ..netdisk.baidu_share import BaiduShareDownloader

        cookie = str(self.options.get("cookie", ""))
        download_dir = Path(str(self.options.get("download_dir", ".")))
        storage = self.options.get("storage")
        proxy = self.options.get("proxy") or {}

        downloader = BaiduShareDownloader(cookie, proxy=proxy)
        items: list[CollectedItem] = []
        try:
            for link in sources:
                text = link.strip()
                if not text:
                    continue
                if on_log:
                    on_log(f"处理分享链接: {text}")
                reports = downloader.fetch(
                    text,
                    password,
                    download_dir,
                    storage=storage,
                    cancel=cancel,
                    on_log=on_log,
                )
                for report in reports:
                    if report.ok and report.path:
                        path = Path(report.path)
                        items.append(CollectedItem(name=path.stem, local_path=path, origin=text))
                    elif on_log:
                        on_log(f"下载失败: {report.path} {report.message}")
        finally:
            downloader.close()
        return items


class TeraBoxSource(SourceAdapter):
    """TeraBox 分享链接：列目录 → 取直链 → 流式下载到工作目录。

    匿名访问受限时可在设置里填浏览器里的 ndus Cookie；
    PikPak 链接目前下载器会明确返回不支持。
    """

    kind = "terabox"
    label = "TeraBox / PikPak 分享"

    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        import hashlib

        from ..netdisk.terabox import TeraBoxDownloader, parse_share_ref

        cookie = str(self.options.get("terabox_cookie", ""))
        download_dir = Path(str(self.options.get("download_dir", "."))) / "terabox"
        proxy = self.options.get("proxy") or {}
        retries = int(self.options.get("retries", 3) or 3)

        downloader = TeraBoxDownloader(
            cookie,
            retries=retries,
            on_log=on_log,
            proxy=proxy,
        )
        items: list[CollectedItem] = []
        try:
            for link in sources:
                text = link.strip()
                if not text:
                    continue

                try:
                    ref = parse_share_ref(text)
                    label = ref.surl or hashlib.sha1(text.encode("utf-8")).hexdigest()[:10]
                except Exception:  # noqa: BLE001 - 解析失败交给下载器报错
                    label = hashlib.sha1(text.encode("utf-8")).hexdigest()[:10]
                dest = download_dir / label

                if on_log:
                    on_log(f"处理 TeraBox 分享: {text}")
                report = downloader.download(
                    text,
                    dest,
                    cancel=cancel,
                    on_progress=on_progress,
                    on_log=on_log,
                )
                if not report.ok or not report.path:
                    if on_log:
                        on_log(f"TeraBox 下载失败: {report.message or '未知错误'}")
                    continue

                root = Path(report.path)
                if not root.exists():
                    continue
                if root.is_file():
                    # 单文件直链：下载器返回的是文件路径而不是目录
                    items.append(
                        CollectedItem(name=root.stem, local_path=root, origin=text)
                    )
                    continue

                entries = sorted(
                    (p for p in root.iterdir() if not p.name.endswith(".part")),
                    key=lambda p: p.name.lower(),
                )
                if len(entries) == 1:
                    entry = entries[0]
                    name = entry.stem if entry.is_file() else entry.name
                    items.append(
                        CollectedItem(name=name, local_path=entry, origin=text)
                    )
                else:
                    # 多个顶层文件/目录一起作为一个处理项（打包成一个作品包）
                    items.append(
                        CollectedItem(name=label, local_path=root, origin=text)
                    )
        finally:
            downloader.close()
        return items


class WebSource(SourceAdapter):
    """网页采集占位。

    接具体源站时在这里实现解析逻辑（请求列表页 → 提取详情 → 拿到资源链接）。
    现在明确抛错，避免用户以为已经支持。
    """

    kind = "web"
    label = "网页采集（待接入源站）"

    def fetch(
        self,
        sources: list[str],
        *,
        password: str = "",
        cancel: CancelToken | None = None,
        on_log: Callable[[str], None] | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_plan: PlanCallback | None = None,
    ) -> list[CollectedItem]:
        raise NotImplementedError(
            "网页采集尚未接入具体源站。请实现 WebSource.fetch()，"
            "或在设置里改用「本地 / 百度 / TeraBox / Telegram」。"
        )


SOURCES: dict[str, type[SourceAdapter]] = {
    LocalSource.kind: LocalSource,
    BaiduShareSource.kind: BaiduShareSource,
    TeraBoxSource.kind: TeraBoxSource,
    WebSource.kind: WebSource,
}

#: Telegram 采集器依赖 telethon（可选安装），延迟导入避免没装依赖时
#: 连本地采集也用不了，同时规避反向 import 形成循环。
_LAZY_SOURCES = {
    "telegram": (".telegram", "TelegramSource"),
}


def make_source(kind: str, **options: object) -> SourceAdapter:
    adapter = SOURCES.get(kind)
    if adapter is None and kind in _LAZY_SOURCES:
        module_name, class_name = _LAZY_SOURCES[kind]
        import importlib

        module = importlib.import_module(module_name, __package__)
        adapter = getattr(module, class_name)
        SOURCES[kind] = adapter
    if adapter is None:
        raise ValueError(f"未知的采集方式: {kind}")
    return adapter(**options)
