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
    ) -> list[CollectedItem]:
        """把源转成 CollectedItem 列表。"""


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
    ) -> list[CollectedItem]:
        from ..netdisk.baidu_share import BaiduShareDownloader

        cookie = str(self.options.get("cookie", ""))
        download_dir = Path(str(self.options.get("download_dir", ".")))
        storage = self.options.get("storage")

        downloader = BaiduShareDownloader(cookie)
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
    ) -> list[CollectedItem]:
        raise NotImplementedError(
            "网页采集尚未接入具体源站。请实现 WebSource.fetch()，"
            "或在设置里改用「本地文件 / 百度分享链接」。"
        )


SOURCES: dict[str, type[SourceAdapter]] = {
    LocalSource.kind: LocalSource,
    BaiduShareSource.kind: BaiduShareSource,
    WebSource.kind: WebSource,
}


def make_source(kind: str, **options: object) -> SourceAdapter:
    try:
        return SOURCES[kind](**options)
    except KeyError as exc:
        raise ValueError(f"未知的采集方式: {kind}") from exc
