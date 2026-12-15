"""从资源名推断文章要素。

站点的分类就是 coser（`getCoser` 查的是 categories 表），
所以这里只产出「coser / 作品 / 角色」三个名字，
真正的去重交给站点端：同名已存在就复用，不会再建一条。

命名风格千奇百怪，这里只做启发式解析，允许用户用模板覆盖标题与正文。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

#: 方括号/圆括号里出现这些，说明是画质、张数或体积标记，不是名字
MARKER_RE = re.compile(
    r"^(?:"
    r"\d{2,4}\s*[pPkK]"
    r"|[48][kK]|hd|fhd|uhd|"
    r"\d+\s*(?:张|p|P|部|集|套|枚|组)"
    r"|无修|无码|有码|全彩|彩色|黑白|高清|超清|原图|原画|完整版|修正版|"
    r"合集|套图|写真|图包|图片|视频|自拍|动图|步兵|骑兵|"
    r"中文|日文|英文|汉化|中字|无字|"
    # 体积：268MB / 1.2G / 3T。单位里的 B 可省略
    r"\d+(?:\.\d+)?\s*(?:[kKmMgGtT][bB]?|[bB])"
    # 纯数字批次号：`20261202a` 这类发布编号，不是名字
    r"|\d{6,}[a-zA-Z]*"
    r"|[vV]\d+(?:\.\d+)?"
    r")$",
    re.IGNORECASE,
)

#: 判断「整段是否只由标记组成」时的切分符。
#: 方括号里常用 `-` 把张数与体积拼在一起（`47P-268MB`），不切开就认不出。
MARKER_SPLIT_RE = re.compile(r"[\s\-_+&,，、]+")

#: 分段用的连接符
SPLIT_RE = re.compile(r"\s*[-–—_|｜·/]+\s*")

#: `#` 开头的词。资源名里 `#` 有两种含义，靠「是否是纯编号」区分：
#:   `#九柒喵`     → 话题/作者标签，去掉 `#` 就是名字
#:   `#20261202a`  → 发布批次号，整段丢掉
#: 要求 `#` 位于开头或空白之后（`xx#号` 这种贴在正文里的不动），
#: 且后接至少一个非空白、非 `#` 的字符。
HASH_RE = re.compile(r"(?:^|(?<=\s))#([^\s#]+)")

#: 批次号：6 位以上数字开头（可带后缀字母），如 `20261202a`
BATCH_RE = re.compile(r"^\d{6,}[a-zA-Z]*$")


#: 标题里需要清掉的残留符号。
#: 注意不能包含括号：`[画师] 作品` 剥掉开头的 `[` 会留下一个孤零零的 `]`。
TRIM_CHARS = " \t-_|·/、,，.。:："

#: 这些词是「说明性身份」，不是具体名字，遇到直接跳过
GENERIC_WORDS = {
    "coser",
    "cos",
    "cosplay",
    "画师",
    "作者",
    "摄影",
    "摄影师",
    "模特",
    "写真",
    "图包",
    "套图",
    "合集",
    "转载",
    "原创",
    "汉化",
    "中字",
    "无字",
    "整理",
}


def _strip_tokens(text: str) -> str:
    """按空格切词，去掉其中的画质/张数/体积标记后再拼回去。

    `[ゆかり] ブルーアーカイブ ホシノ 4K 无修` 里的 `4K`、`无修`
    混在正文段里，只按整段匹配是去不掉的。
    """
    tokens = [tok for tok in text.split(" ") if tok and not _is_marker(tok)]
    return " ".join(tokens).strip(TRIM_CHARS)


def _normalize(text: str) -> str:
    """全角括号转半角，去掉换行与多余空白。"""
    table = str.maketrans({"【": "[", "】": "]", "（": "(", "）": ")", "〔": "[", "〕": "]"})
    return re.sub(r"\s+", " ", text.translate(table)).strip()


def _strip_hashes(text: str) -> str:
    """处理 `#` 词：批次号整段删掉，其余去掉 `#` 保留名字。

    `#九柒喵 - 阳菜 捉迷藏 [47P-268MB] #20261202a`
        → `九柒喵 - 阳菜 捉迷藏 [47P-268MB]`
    """
    return HASH_RE.sub(lambda m: "" if BATCH_RE.match(m.group(1)) else m.group(1), text)


def _clean(text: str) -> str:
    """归一化 + 去 `#`，并把因此产生的多余空白与残留分隔符收拾干净。

    批次号被删掉后尾部常留下 ` ` 或 `-`，所以要再 trim 一次。
    """
    return _strip_hashes(_normalize(text)).strip(TRIM_CHARS)


def _is_marker(text: str) -> bool:
    return bool(MARKER_RE.match(text.strip()))


def _all_markers(text: str) -> bool:
    """整段只由标记词组成（`8K 无修 120P`、`47P-268MB`）。"""
    tokens = [tok for tok in MARKER_SPLIT_RE.split(_normalize(text)) if tok]
    return bool(tokens) and all(_is_marker(tok) for tok in tokens)


@dataclass
class NameParts:
    """从资源名里拆出来的要素。"""

    coser: str = ""
    work: str = ""
    character: str = ""
    raw: str = ""

    @property
    def filled(self) -> int:
        return sum(1 for value in (self.coser, self.work, self.character) if value)


def _strip_generic_prefix(text: str) -> str:
    """切掉开头的身份说明词：`coser 九柒喵` → `九柒喵`。

    只在说明词后面还有内容时才切，避免把单独一个 `coser` 切成空串。
    """
    tokens = text.split(" ")
    while len(tokens) > 1 and tokens[0].lower() in GENERIC_WORDS:
        tokens.pop(0)
    return " ".join(tokens).strip(TRIM_CHARS)


def parse_name(raw: str) -> NameParts:
    """解析资源名。

    常见几种写法：

        [画师] 作品名 (角色) [120P]   → coser=画师 work=作品名 character=角色
        画师 - 作品名 - 角色          → 三段各就各位
        画师 作品名                   → coser + work
        作品名                        → 全部当成 work，coser 留空（由默认分类兜底）
        #画师 - 角色 作品 [#47P-268MB] #批次号 → `#` 与体积标记都不参与命名
    """
    text = _clean(raw)
    parts = NameParts(raw=text)
    if not text:
        return parts

    square = [item.strip() for item in re.findall(r"\[([^\]]*)\]", text)]
    paren = [item.strip() for item in re.findall(r"\(([^)]*)\)", text)]
    square = [item for item in square if item and not _all_markers(item)]
    paren = [item for item in paren if item and not _all_markers(item)]

    core = re.sub(r"\[[^\]]*\]|\([^)]*\)", " ", text)
    segments = [_strip_tokens(seg.strip(TRIM_CHARS)) for seg in SPLIT_RE.split(core)]
    segments = [seg for seg in segments if seg and not _is_marker(seg)]
    # 开头的「coser / 画师」这类说明词不是名字。
    # 整段命中直接丢；`coser 九柒喵` 这种前缀写法只切掉说明词，留下真正的名字。
    while segments:
        head = segments[0]
        if head.lower() in GENERIC_WORDS:
            segments.pop(0)
            continue
        trimmed = _strip_generic_prefix(head)
        if trimmed:
            segments[0] = trimmed
        break

    if len(square) >= 2:
        # `[作者] [作品] 角色` —— 两个方括号时前者是作者、后者是作品
        parts.coser = square[0]
        parts.work = square[1]
        parts.character = paren[0] if paren else (segments[0] if segments else "")
    elif square:
        # 方括号在资源命名里几乎总是作者/coser
        parts.coser = square[0]
        parts.work = segments[0] if segments else ""
        if paren:
            parts.character = paren[0]
        elif len(segments) > 1:
            parts.character = segments[1]
    elif len(segments) >= 2:
        parts.coser = segments[0]
        parts.work = segments[1]
        if paren:
            parts.character = paren[0]
        elif len(segments) > 2:
            parts.character = segments[2]
    elif segments:
        # 只有一段：判断不了是作者还是作品，统一当成作品名，
        # 分类由默认分类兜底，避免把作品名错建成 coser
        parts.work = segments[0]
        if paren:
            parts.character = paren[0]

    return parts


def clean_title(raw: str) -> str:
    """把资源名洗成标题：去掉 `#`、画质/张数/体积标记，保留原有风格。"""
    text = _clean(raw)
    text = re.sub(r"\[([^\]]*)\]", lambda m: "" if _all_markers(m.group(1)) else f"[{m.group(1)}]", text)
    text = re.sub(r"\(([^)]*)\)", lambda m: "" if _all_markers(m.group(1)) else f"({m.group(1)})", text)
    # 标记可能混在空格分隔的词里（`... ホシノ 4K 无修`）
    text = _strip_tokens(text)
    # 删掉整段方括号后可能留下 ` - ` 这种悬空分隔符
    text = re.sub(r"\s*[-–—_|｜·/]\s*$", "", text).strip(TRIM_CHARS)
    return text or _clean(raw)


@dataclass
class ArticleDraft:
    """一篇文章的草稿。"""

    title: str
    coser: str
    work: str
    character: str
    summary: str
    content: str
    tags: list[str] = field(default_factory=list)
    parts: NameParts | None = None
    #: 实体资料（头像 / 背景 / 角色简介），随发布提交，站点只补空字段
    profile: dict[str, str] = field(default_factory=dict)


def build_draft(
    raw_name: str,
    *,
    image_count: int,
    video_count: int = 0,
    default_category: str = "",
    title_template: str = "",
    content_template: str = "",
    nsfw: bool = True,
    coser_override: str = "",
    work_override: str = "",
    character_override: str = "",
) -> ArticleDraft:
    """按资源名生成文章草稿。

    image_count / video_count 用于摘要与正文里的数量描述。
    default_category：解析不出 coser 时用的兜底分类（站点会复用它，不会重复建）。
    *_override：界面上手动填写的名称，非空时优先于资源名解析结果。
    """
    parts = parse_name(raw_name)
    coser = coser_override.strip() or parts.coser or default_category
    work = work_override.strip() or parts.work
    character = character_override.strip() or parts.character

    if title_template.strip():
        title = (
            title_template.replace("{coser}", coser)
            .replace("{work}", work)
            .replace("{character}", character)
            .replace("{raw}", _normalize(raw_name))
        )
        title = re.sub(r"\s+", " ", title).strip(TRIM_CHARS)
    else:
        title = ""

    if not title:
        title = clean_title(raw_name)

    if not title:
        title = coser or work or "未命名作品"

    # 摘要：一句话说清「谁 / 什么 / 多少」
    pieces: list[str] = []
    if coser:
        pieces.append(f"{coser} 的")
    if work:
        pieces.append(f"《{work}》")
    if character:
        pieces.append(f"{character} ")
    head = "".join(pieces).strip()
    counts = [f"{image_count} 张图片"]
    if video_count:
        counts.append(f"{video_count} 个视频")
    summary = f"{head}主题写真，" + "、".join(counts) + "。"

    if content_template.strip():
        content = (
            content_template.replace("{coser}", coser)
            .replace("{work}", work)
            .replace("{character}", character)
            .replace("{title}", title)
            .replace("{image_count}", str(image_count))
            .replace("{video_count}", str(video_count))
        )
        content = re.sub(r"[ \t]+", " ", content).strip()
    else:
        sentences = [summary]
        if character:
            sentences.append(f"角色为 {character}，画面以该角色的经典造型为主。")
        sentences.append("预览图已转为 AVIF 格式，按顺序排列；原图请在下载区获取压缩包。")
        # 站点正文按纯文本渲染（Astro 会转义），用换行排版，不用 HTML
        content = "\n".join(sentences)

    tags: list[str] = []
    for value in (coser, work, character):
        value = value.strip()
        if value and value not in tags:
            tags.append(value)
    if nsfw and "NSFW" not in tags:
        tags.append("NSFW")

    return ArticleDraft(
        title=title[:200],
        coser=coser[:80],
        work=work[:120],
        character=character[:120],
        summary=summary[:300],
        content=content,
        tags=tags,
        parts=parts,
    )
