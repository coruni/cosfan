"""界面数据模型：采集表格的一行、状态色、可编辑字段。

界面层不持有任何控件引用——Pyzed 是「状态 → view() → 控件」的声明式模型，
所以这里只定义纯数据，`app.py` 改数据，`views/` 负责画。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from ..core.config import ROW_KEY_SEPARATOR
from ..pipeline.runner import STAGES

#: 输入源类型：(内部 key, 界面标签)
SOURCE_KINDS: list[tuple[str, str]] = [
    ("local", "本地文件 / 目录"),
    ("baidu_share", "百度分享链接"),
    ("galleryepic", "GalleryEpic 图站"),
]
KIND_LABEL: dict[str, str] = dict(SOURCE_KINDS)
KIND_OF_LABEL: dict[str, str] = {label: key for key, label in SOURCE_KINDS}
#: 表格里用的短标签（类型列只有 ~90px）
KIND_SHORT: dict[str, str] = {
    "local": "本地",
    "baidu_share": "百度",
    "galleryepic": "图站",
}
KIND_ICON: dict[str, str] = {
    "local": "folder",
    "baidu_share": "cloud",
    "galleryepic": "globe",
}

#: 表格里的行状态
WAITING = "等待"
COLLECTING = "采集中"
RUNNING = "处理中"
DONE = "完成"
FAILED = "失败"
MISSING = "未产出"

#: 「不用填 ID」的图站来源占位值（与 pipeline.galleryepic.AUTO_SOURCE 一致）。
#: 它是内部触发值，不是一件作品：表格里只显示简短的「图站」，
#: 不出现「图站最新列表（自动）」这类看着像一条采集任务的字样。
AUTO_ORIGIN = "auto"
AUTO_LABEL = "图站"

#: 状态 → 徽章配色（Pyzed 的 tint 名）
STATUS_TINT: dict[str, str] = {
    WAITING: "hint",
    COLLECTING: "info",
    RUNNING: "accent",
    DONE: "success",
    FAILED: "error",
    MISSING: "warning",
}
STATUS_ICON: dict[str, str] = {
    WAITING: "circle-dashed",
    COLLECTING: "loader",
    RUNNING: "loader",
    DONE: "circle-check",
    FAILED: "circle-x",
    MISSING: "circle-alert",
}

#: 名称字段：(键, 显示名)
NAME_FIELDS: list[tuple[str, str]] = [
    ("coser", "Coser"),
    ("work", "作品"),
    ("character", "角色"),
]

#: 资料字段（名称之外，上传站点时一起写入）：(键, 显示名)
PROFILE_FIELDS: list[tuple[str, str]] = [
    ("coser_avatar", "Coser 头像"),
    ("coser_background", "Coser 背景"),
    ("coser_description", "Coser 简介"),
    ("character_avatar", "角色头像"),
    ("character_background", "角色背景"),
    ("character_description", "角色简介"),
]

#: 13 个阶段的键，表格里算单项进度用
STAGE_KEYS: list[str] = [key for key, _label in STAGES]
STAGE_LABEL: dict[str, str] = dict(STAGES)

#: 一行拆成多行时要带下去的字段（用户手填的 coser / 作品 / 角色与头像背景）
INHERIT_FIELDS: list[str] = [key for key, _ in NAME_FIELDS] + [
    key for key, _ in PROFILE_FIELDS
]

#: 日志等级 → ui.console 认的等级名
LOG_LEVEL: dict[str, str] = {
    "debug": "debug",
    "info": "info",
    "success": "event",
    "warn": "warning",
    "error": "error",
}


@dataclass
class SourceRow:
    """采集表格里的一行：一个输入源 + 它的手填资料 + 运行状态。"""

    id: int
    origin: str
    kind: str = "local"
    #: 表格里的序号（1-based，按当前行序刷新）。与 id 区分开：
    #: 图站展开会替换原行，id 会跳号，序号不会。
    seq: int = 0
    #: 「来源」列的替代显示。图站展开成多行后 origin 是内部行 key（auto::11123），
    #: 显示作品名更可读；空则回退到 origin 的省略形式。
    display: str = ""
    coser: str = ""
    work: str = ""
    character: str = ""
    coser_avatar: str = ""
    coser_background: str = ""
    coser_description: str = ""
    character_avatar: str = ""
    character_background: str = ""
    character_description: str = ""
    #: 运行状态（WAITING / RUNNING / DONE ...）
    status: str = WAITING
    #: 状态行下面的说明：失败原因、产物名等
    detail: str = ""
    #: 0.0–1.0，按阶段推进
    percent: float = 0.0
    #: 最近进入的阶段
    stage: str = ""

    # ---------------------------------------------------------------- 展示

    def heading(self, limit: int = 44) -> str:
        """表格「标题」列：这一条到底是什么作品。

        图站展开的行在详情页解析完之前只有占位名（作品 #id），解析完
        `display` 会换成真实标题；本地文件则退回文件名。
        """
        text = (self.display or self.coser or guess_name(self.origin)).strip()
        return self._ellipsis(text, limit)

    def short_origin(self, limit: int = 72) -> str:
        """表格「来源」列：这条是从哪儿来的。

        展开行（`原来源::作品ID`）要回到原来源，不然九行都显示内部标识。
        """
        text = self.origin.strip()
        if ROW_KEY_SEPARATOR in text:
            text = text.rsplit(ROW_KEY_SEPARATOR, 1)[0]
        if text == AUTO_ORIGIN:
            return AUTO_LABEL
        if not text:
            return ""
        return self._ellipsis(text, limit)

    @staticmethod
    def _ellipsis(text: str, limit: int) -> str:
        """太长就中段省略，保留头尾更有辨识度。"""
        if len(text) <= limit:
            return text
        head = max(8, limit // 2 - 2)
        tail = max(6, limit - head - 1)
        return f"{text[:head]}…{text[-tail:]}"

    def title(self) -> str:
        """日志里指代这一行用的短名。"""
        name = self.coser or self.work or self.display or guess_name(self.origin)
        return name or f"#{self.id}"

    def fields(self) -> dict[str, str]:
        """名称 + 资料，按键取值的统一入口。"""
        data = {key: getattr(self, key) for key, _ in NAME_FIELDS}
        data.update({key: getattr(self, key) for key, _ in PROFILE_FIELDS})
        return data

    def is_blank(self) -> bool:
        """没有任何手填内容：不需要进 overrides。"""
        return not any(str(value).strip() for value in self.fields().values())

    def progress_percent(self) -> int:
        return int(round(max(0.0, min(1.0, self.percent)) * 100))


def guess_name(origin: str) -> str:
    """从路径 / 链接里猜一个名字，用于日志与兜底命名。"""
    text = origin.strip().rstrip("\\/")
    if not text:
        return ""
    if text == AUTO_ORIGIN:
        return "图站最新"
    for sep in ("\\", "/"):
        if sep in text:
            text = text.rsplit(sep, 1)[-1]
    for suffix in (".7z", ".zip", ".rar", ".tar", ".lz4", ".zst"):
        if text.lower().endswith(suffix):
            text = text[: -len(suffix)]
    return text


@dataclass
class StageState:
    """一个阶段的状态：idle / running / ok / fail / skip。"""

    status: str = "idle"
    detail: str = ""


@dataclass
class SiteCatalog:
    """站点查询回来的可选项与资料。"""

    cosers: list[str] = field(default_factory=list)
    works: list[str] = field(default_factory=list)
    characters: list[str] = field(default_factory=list)
    coser_profiles: dict[str, dict] = field(default_factory=dict)
    character_profiles: dict[str, list[dict]] = field(default_factory=dict)

    @property
    def empty(self) -> bool:
        return not (self.cosers or self.works or self.characters)

    def summary(self) -> str:
        return (
            f"Coser {len(self.cosers)} · 作品 {len(self.works)} · 角色 {len(self.characters)}"
        )


__all__ = [
    "AUTO_LABEL",
    "AUTO_ORIGIN",
    "COLLECTING",
    "DONE",
    "FAILED",
    "INHERIT_FIELDS",
    "KIND_ICON",
    "KIND_LABEL",
    "KIND_SHORT",
    "KIND_OF_LABEL",
    "LOG_LEVEL",
    "MISSING",
    "NAME_FIELDS",
    "PROFILE_FIELDS",
    "RUNNING",
    "STAGES",
    "STAGE_KEYS",
    "STAGE_LABEL",
    "STATUS_ICON",
    "STATUS_TINT",
    "SOURCE_KINDS",
    "SiteCatalog",
    "SourceRow",
    "StageState",
    "WAITING",
]
