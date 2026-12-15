"""采集软件主程序（Pyzed：Rust/Iced 渲染，GPU 绘制）。

架构
----
界面用 Pyzed 的声明式模型：**状态在 App 上，`view()` 只负责把状态画出来**。

    settings / rows / stages / logs ...   ← 唯一数据源（本类字段）
    views/*.build(app)                    ← 纯函数，读状态返回控件树
    view()                                ← 拼外壳 + 当前页 + 弹窗

好处是彻底没有「控件引用」这回事：换页、换主题、重建一次 view() 都不需要
迁移状态，也就不会出现 Tk 那套「延迟回调打到已销毁控件」的问题。

线程模型
--------
流水线跑在后台线程，只往 EventBus 发事件；`EventBridge` 把这些事件攒成批，
用 `pz.post` 唤醒 UI 线程，UI 线程一次取走整批再统一重画。
所以日志刷得再快，也不会出现一个事件一次重排。
"""

from __future__ import annotations

import threading
import time
import traceback
from functools import partial
from pathlib import Path
from typing import Any

import pyzed as pz
from pyzed import ui

from ..core.binaries import probe_toolchain
from ..core.config import (
    DEFAULT_AD_PATTERNS,
    DEFAULT_KEEP_DIRS,
    STATE_DIR,
    AppSettings,
    JobSpec,
    SourceMeta,
    load_settings,
    save_settings as persist_settings,
)
from ..core.events import Event, EventBus, EventType
from ..core.logging_setup import setup_logging
from ..core.proxy import proxy_from_settings, scope_allows
from ..netdisk import available_kinds
from ..netdisk import create as create_storage
from ..pipeline.runner import STAGES, Pipeline
from ..site.client import SiteClient
from .bridge import WAKE, EventBridge
from .model import (
    COLLECTING,
    INHERIT_FIELDS,
    DONE,
    FAILED,
    KIND_LABEL,
    KIND_OF_LABEL,
    LOG_LEVEL,
    MISSING,
    RUNNING,
    STAGE_KEYS,
    WAITING,
    SiteCatalog,
    SourceRow,
    StageState,
    guess_name,
)
from .views import collection, logs as logs_view, settings as settings_view, storage as storage_view

#: 侧边栏：(键, 名称, 图标)
NAV: list[tuple[str, str, str]] = [
    ("collect", "采集", "layers"),
    ("storage", "存储", "database"),
    ("settings", "设置", "settings-2"),
    ("logs", "日志", "scroll-text"),
]

#: 日志保留条数（内存里）
LOG_LIMIT = 4_000

#: 侧边栏里最多列出多少个来源做日志过滤（行太多时下拉会变砖）
LOG_SOURCE_LIMIT = 50

#: 主题：(设置值, 名称, Pyzed 主题)
THEMES = {
    "dark": pz.themes.PYZED_DARK,
    "light": pz.themes.PYZED_LIGHT,
}


class CollectionApp(pz.App):
    """采集工具主窗口。"""

    title = "文章处理工具"
    size = (1440, 900)
    min_size = (1200, 720)

    # ---------------------------------------------------------------- 初始化

    def __init__(self) -> None:
        self.settings: AppSettings = load_settings()
        self.theme = THEMES.get(self.settings.theme, pz.themes.PYZED_DARK)
        self.page = "collect"

        # --- 采集队列
        self.rows: list[SourceRow] = []
        self._next_id = 1
        self.selected: SourceRow | None = None
        self.kind = "local"
        self.add_text = ""
        self.share_password = ""
        self.sort_by: str | None = None
        self.sort_desc = False
        self.profile_open = True
        self.show_inspector = True

        # --- 运行态
        self.running = False
        self.progress = 0.0
        self.progress_label = "就绪"
        self.status_text = "就绪"
        self.stages: dict[str, StageState] = {key: StageState() for key, _ in STAGES}
        self._worker: threading.Thread | None = None
        self._cancel: Any = None
        self._by_origin: dict[str, SourceRow] = {}
        self._by_name: dict[str, SourceRow] = {}
        self._busy: set[tuple[int, str]] = set()

        # --- 日志
        self.log_entries: list[Any] = []
        self.hidden_levels: set[str] = set()
        self.log_query = ""
        self.log_source: str | None = None
        self._log_seq = 0

        # --- 站点
        self.site = SiteCatalog()
        self.site_query = ""
        self.site_status = "未查询站点"
        self.site_busy = False

        # --- 弹窗
        self.bulk_open = False
        self.bulk_text = ""
        # Telegram 登录验证码 / 两步验证密码：worker 线程发起请求，UI 弹窗收输入
        self.auth_request: dict[str, Any] | None = None
        self.auth_text = ""
        self.auth_status = ""
        self._auth_answer: threading.Event | None = None
        self._auth_value = ""
        self.telegram_status = "未登录"
        #: 代理测试是否正在进行（设置页按钮防重复点）
        self.proxy_busy = False
        self.proxy_status = "未测试"

        # --- 设置表单 / 存储
        self.form: dict[str, str] = {}
        self.form_epoch = 0
        self.flags: dict[str, bool] = {}
        self.lists: dict[str, list[str]] = {}
        self.storage_items: dict[str, dict[str, Any]] = {}
        self.storage_status: dict[str, str] = {}
        self.storage_tint: dict[str, str] = {}
        self.storage_busy: dict[str, bool] = {}
        self.toolchain_text = ""
        #: Telegram 登录是否正在进行（设置页按钮防重复点）
        self.telegram_busy = False
        #: 设置页当前分段（太长的一页切成几段，进来只看一段）
        self.settings_section = "basic"

        # --- 事件通路：日志要在建界面之前接好，启动阶段的记录才不会丢
        self.bus = EventBus()
        setup_logging(self.bus)
        self.bridge = EventBridge(self.bus)

        self._load_form()
        self.refresh_toolchain()
        self._push_log("界面已就绪（Pyzed 渲染）", "info")

    # ---------------------------------------------------------------- 视图

    def view(self) -> Any:
        # 序号按「表格里的第几行」算，不用内部 id：频道展开会替换原行，
        # 直接显示 id 会从 2 开始跳号，看着像丢了数据。
        for index, row in enumerate(self.rows, start=1):
            row.seq = index
        body = self._page_view(self.page)
        shell = pz.column(
            [
                pz.row(
                    [
                        self._rail(),
                        pz.container(body, width="fill", height="fill"),
                    ],
                    spacing=0,
                    height="fill",
                    align="start",
                ),
                self._status_bar(),
            ],
            spacing=0,
            height="fill",
        )

        dialog = None
        if self.bulk_open:
            dialog = collection.bulk_modal(self)
        elif self.auth_request is not None:
            dialog = collection.auth_modal(self)
        return ui.dialog_layer(shell, dialog)

    def _page_view(self, page: str) -> Any:
        if page == "storage":
            return storage_view.build(self)
        if page == "settings":
            return settings_view.build(self)
        if page == "logs":
            return logs_view.build(self)
        return collection.build(self)

    def _rail(self) -> Any:
        t = self.resolved_theme()
        nav = [
            ui.button(
                label,
                icon=icon,
                variant="ghost",
                full_width=True,
                selected=self.page == key,
                on_press=partial(self.go, key),
                keys=f"ctrl-{index}",
            )
            for index, (key, label, icon) in enumerate(NAV, start=1)
        ]

        theme_pick = ui.segmented(
            ["深色", "浅色"],
            "浅色" if self.settings.theme == "light" else "深色",
            self.set_theme_mode,
            size="sm",
        )

        footer = pz.column(
            [
                ui.label("主题", size="sm", color="text_muted"),
                theme_pick,
                ui.label(f"v{self._version()}", size="sm", color="text_placeholder", mono=True),
            ],
            spacing=6,
            padding=(8, 8, 8, 10),
        )

        return pz.container(
            pz.column(
                [
                    pz.column(nav, spacing=2, padding=(8, 8, 8, 0)),
                    pz.vspace(),
                    footer,
                ],
                height="fill",
            ),
            width=150,
            height="fill",
            bg=t.panel,
            border_color=t.border,
            border_width=0.0,
        )

    def _status_bar(self) -> Any:
        busy = self.running
        start = [
            pz.icon("loader" if busy else "circle-check", size=12),
            ui.label(self.status_text, size="sm", mono=False),
        ]
        end = [
            ui.label(f"队列 {len(self.rows)} 行", size="sm", color="text_muted"),
            ui.divider(vertical=True),
            ui.label(
                "7z ✓" if self._sevenzip_ok else "7z ✗",
                size="sm",
                color="text_muted" if self._sevenzip_ok else "text_placeholder",
                mono=True,
            ),
        ]
        return ui.status_bar(start=start, end=end)

    @property
    def _sevenzip_ok(self) -> bool:
        return not self.toolchain_text.startswith("✗")

    @staticmethod
    def _version() -> str:
        from .. import __version__

        return __version__

    # ---------------------------------------------------------------- 外壳交互

    def go(self, page: str) -> None:
        self.page = page

    def set_theme_mode(self, picked: Any) -> None:
        name = "light" if str(picked) == "浅色" else "dark"
        if name == self.settings.theme:
            return
        self.settings.theme = name
        self.theme = THEMES[name]
        persist_settings(self.settings)

    def on_key(self, combo: str) -> Any:
        for index, (key, _label, _icon) in enumerate(NAV, start=1):
            if combo == f"ctrl-{index}":
                self.go(key)
                return None
        if combo == "ctrl-enter" and not self.running:
            self.start_job()
        return None

    def on_file_drop(self, path: str) -> None:
        """把文件/目录拖进窗口 = 添加一行（本地类型）。"""
        if not path:
            return
        self.kind = "local"
        self._add_rows([path])
        self._push_log(f"已拖入：{path}", "success")

    def on_close(self) -> bool:
        try:
            self.cancel_job()
            self.save_settings()
        except Exception:  # noqa: BLE001 - 退出路径上不抛
            pass
        return True

    # ---------------------------------------------------------------- 采集队列

    @property
    def add_placeholder(self) -> str:
        return {
            "local": "粘贴目录 / 压缩包路径，回车添加",
            "baidu_share": "粘贴 https://pan.baidu.com/s/xxxx 链接，回车添加",
            "terabox": "粘贴 TeraBox / PikPak 分享链接（可带提取码），回车添加",
            "telegram": "粘贴 t.me 消息链接（单个文件）或频道链接（批量），回车添加",
        }.get(self.kind, "粘贴地址，回车添加")

    def set_add_text(self, text: str) -> None:
        self.add_text = text

    def set_kind(self, label: str) -> None:
        self.kind = KIND_OF_LABEL.get(label, self.kind)

    def set_share_password(self, text: str) -> None:
        self.share_password = text

    def add_source(self, *_args: Any) -> None:
        self._add_rows([self.add_text])
        self.add_text = ""

    def _add_rows(self, texts: list[str]) -> None:
        added = 0
        skipped = 0
        for raw in texts:
            for line in str(raw or "").replace("\r", "\n").split("\n"):
                origin = line.strip()
                if not origin:
                    continue
                if self._find_by_origin(origin) is not None:
                    skipped += 1
                    continue
                self.rows.append(
                    SourceRow(id=self._take_id(), origin=origin, kind=self.kind)
                )
                added += 1
        if added:
            self.selected = self.selected or self.rows[-1]
            self._push_log(f"已添加 {added} 行来源", "success")
        if skipped:
            self._push_log(f"跳过 {skipped} 行重复来源", "debug")

    def _take_id(self) -> int:
        value = self._next_id
        self._next_id += 1
        return value

    def _find_by_origin(self, origin: str) -> SourceRow | None:
        for row in self.rows:
            if row.origin == origin:
                return row
        return None

    def find_row(self, row_id: int) -> SourceRow | None:
        for row in self.rows:
            if row.id == row_id:
                return row
        return None

    def select_row(self, row: Any) -> None:
        self.selected = row if isinstance(row, SourceRow) else None

    def update_row(self, row_id: int, field: str, value: Any) -> None:
        row = self.find_row(row_id)
        if row is None:
            return
        setattr(row, field, str(value))
        if self.selected is not None and self.selected.id == row_id:
            self.selected = row

    def remove_row(self, row_id: int, *_args: Any) -> None:
        row = self.find_row(row_id)
        if row is None:
            return
        self.rows = [item for item in self.rows if item.id != row_id]
        if self.selected is not None and self.selected.id == row_id:
            self.selected = None
        self._push_log(f"已删除一行：{row.short_origin(48)}", "debug")

    def clear_rows(self, *_args: Any) -> None:
        if not self.rows:
            return
        count = len(self.rows)
        self.rows = []
        self.selected = None
        self._push_log(f"已清空队列（{count} 行）", "debug")

    def sort_rows(self, title: str) -> None:
        if self.sort_by == title:
            self.sort_desc = not self.sort_desc
        else:
            self.sort_by = title
            self.sort_desc = False

    def toggle_inspector(self, *_args: Any) -> None:
        self.show_inspector = not self.show_inspector

    def toggle_profile(self, *_args: Any) -> None:
        self.profile_open = not self.profile_open

    # ---------------------------------------------------------------- 站点资料

    def set_site_query(self, text: str) -> None:
        self.site_query = text

    def suggestions_for(self, key: str) -> list[str]:
        return {
            "coser": self.site.cosers,
            "work": self.site.works,
            "character": self.site.characters,
        }.get(key, [])

    def apply_suggestion(self, row_id: int, key: str, picked: Any) -> None:
        """从站点候选里选一个名字：填名称，并顺手带上头像 / 背景 / 简介。"""
        row = self.find_row(row_id)
        name = str(picked or "").strip()
        if row is None or not name:
            return
        setattr(row, key, name)
        if self.selected is not None and self.selected.id == row_id:
            self.selected = row

        if key == "coser":
            data = self.site.coser_profiles.get(name)
            if not data:
                return
            row.coser_avatar = str(data.get("avatar") or "") or row.coser_avatar
            row.coser_background = str(data.get("background") or "") or row.coser_background
            row.coser_description = str(data.get("description") or "") or row.coser_description
            self.profile_open = True
            self._push_log(f"已带入站点 Coser 资料：{name}", "success")
            return

        if key == "character":
            items = self.site.character_profiles.get(name) or []
            if not items:
                return
            work = row.work.strip().lower()
            data = next(
                (
                    item
                    for item in items
                    if str(item.get("workName") or "").strip().lower() == work
                ),
                items[0],
            )
            row.character_description = str(data.get("description") or "") or row.character_description
            row.character_avatar = str(data.get("avatar") or "") or row.character_avatar
            row.character_background = (
                str(data.get("background") or "") or row.character_background
            )
            self.profile_open = True
            self._push_log(f"已带入站点角色资料：{name}", "success")

    def _http_proxy(self) -> dict[str, str]:
        """普通 HTTP 请求用的代理映射（站点查询 / 网盘探测）。"""
        spec = proxy_from_settings(self.settings)
        if not spec.enabled or spec.is_mtproxy:
            return {}
        if not scope_allows(self.settings.proxy_scope, "http"):
            return {}
        return spec.requests_proxies()

    def lookup_site(self, *_args: Any) -> None:
        if not self._site_ready():
            self.site_status = "未配置站点"
            self._push_log("请先在设置页填写站点地址与入库密钥", "warn")
            return

        self.site_busy = True
        self.site_status = "查询中…"
        settings = self.settings
        query = self.site_query.strip()

        def task() -> dict:
            return SiteClient(
                settings.site_base_url,
                settings.site_token,
                proxy=self._http_proxy(),
            ).lookup(query)

        self._run_async(task, self._on_lookup_done)

    def _on_lookup_done(self, result: dict | None, error: Exception | None) -> None:
        self.site_busy = False
        if error is not None:
            self.site_status = "查询失败"
            self._push_log(f"站点查询失败: {error}", "error")
            return

        payload = result or {}
        coser_items = [item for item in payload.get("cosers", []) if item.get("name")]
        work_items = [item for item in payload.get("works", []) if item.get("name")]
        character_items = [
            item for item in payload.get("characters", []) if item.get("name")
        ]

        catalog = SiteCatalog()
        catalog.cosers = [str(item["name"]) for item in coser_items]
        catalog.works = [str(item["name"]) for item in work_items]
        catalog.characters = [str(item["name"]) for item in character_items]
        catalog.coser_profiles = {str(item["name"]): item for item in coser_items}
        for item in character_items:
            catalog.character_profiles.setdefault(str(item["name"]), []).append(item)
        self.site = catalog

        self.site_status = catalog.summary()
        self._push_log(f"站点资料：{catalog.summary()}", "info")

    def _site_ready(self) -> bool:
        settings = self.settings
        return bool(
            settings.site_enabled
            and settings.site_base_url.strip()
            and settings.site_token.strip()
        )

    def busy_target(self, row_id: int, target: str) -> bool:
        return (row_id, target) in self._busy

    def enrich(self, row_id: int, target: str, *_args: Any) -> None:
        row = self.find_row(row_id)
        if row is None:
            return
        if not self._site_ready():
            self._push_log("请先在设置页填写站点地址与入库密钥", "warn")
            return

        settings = self.settings
        client = SiteClient(
            settings.site_base_url,
            settings.site_token,
            proxy=self._http_proxy(),
        )

        if target == "coser":
            name = row.coser.strip()
            if not name:
                self._push_log("先填写 Coser 名称（或粘贴 X 链接）再补全", "warn")
                return
            self._busy.add((row_id, "coser"))
            self._push_log(f"正在补全 Coser「{name}」…", "info")
            self._run_async(
                lambda: client.enrich_coser(name),
                partial(self._apply_enrich, row_id, "coser", name),
            )
            return

        work = row.work.strip()
        character = row.character.strip()
        if not work or not character:
            self._push_log("补全角色需要先填作品名和角色名", "warn")
            return
        self._busy.add((row_id, "character"))
        self._push_log(f"正在补全角色「{work} / {character}」…", "info")
        self._run_async(
            lambda: client.enrich_character(work, character),
            partial(self._apply_enrich, row_id, "character", character),
        )

    def _apply_enrich(
        self, row_id: int, target: str, requested: str, result: Any, error: Exception | None
    ) -> None:
        self._busy.discard((row_id, target))
        row = self.find_row(row_id)
        if row is None:
            return
        if error is not None:
            self._push_log(f"{'Coser' if target == 'coser' else '角色'}补全失败: {error}", "error")
            return

        data = result or {}
        self.profile_open = True
        if target == "coser":
            row.coser_avatar = str(data.get("avatar") or "") or row.coser_avatar
            row.coser_background = str(data.get("background") or "") or row.coser_background
            row.coser_description = str(data.get("description") or "") or row.coser_description
            canonical = str(data.get("name") or "").strip()
            if canonical and (not row.coser or row.coser.startswith(("@", "http"))):
                row.coser = canonical
            source = str(data.get("source") or "X")
            self._push_log(f"Coser 资料已补全：{canonical or requested}（{source}）", "success")
            return

        row.character_avatar = str(data.get("avatar") or "") or row.character_avatar
        row.character_background = str(data.get("background") or "") or row.character_background
        row.character_description = str(data.get("description") or "") or row.character_description
        source = str(data.get("source") or "Bangumi/AniList")
        self._push_log(
            f"角色资料已补全：{str(data.get('name') or requested)}（{source}）", "success"
        )

    # ---------------------------------------------------------------- 运行任务

    def start_job(self, *_args: Any) -> None:
        if self.running:
            self._push_log("已有任务在运行，请等待或先取消", "warn")
            return

        rows = [row for row in self.rows if row.origin.strip()]
        if not rows:
            self._push_log("请先添加来源（目录 / 压缩包 / Telegram 链接）", "warn")
            return
        sources = [row.origin for row in rows]

        if self.kind == "local":
            missing = [row.origin for row in rows if not Path(row.origin).expanduser().exists()]
            if missing:
                self._push_log(f"以下路径不存在：{', '.join(missing[:3])}", "error")
                return
        elif self.kind == "telegram":
            from ..pipeline.telegram import TelegramError, is_telegram_link

            invalid = [row.origin for row in rows if not is_telegram_link(row.origin)]
            if invalid:
                self._push_log(f"以下不是 Telegram 链接：{', '.join(invalid[:3])}", "warn")
            if len(invalid) == len(rows):
                return

        self.save_settings(quiet=True)

        overrides: dict[str, SourceMeta] = {}
        for row in rows:
            if row.is_blank():
                continue
            overrides[row.origin] = SourceMeta(
                coser=row.coser,
                coser_avatar=row.coser_avatar,
                coser_background=row.coser_background,
                coser_description=row.coser_description,
                work=row.work,
                character=row.character,
                character_description=row.character_description,
                character_background=row.character_background,
                character_avatar=row.character_avatar,
            )

        spec = JobSpec(
            sources=sources,
            share_password=self.share_password.strip(),
            archive_password=self.settings.archive_password,
            overrides=overrides,
            # 频道展开出来的行只在运行时才有，overrides 那份快照拿不到它们，
            # 这里补一个现查：每行单独补的 coser / 作品 / 角色也能生效。
            override_of=self._live_meta,
        )

        pipeline = Pipeline(
            self.settings,
            self.bus,
            rename_before_flatten=self.settings.rename_before_flatten,
            request_code=self.request_code,
            request_password=self.request_password,
        )

        # 队列重置：只动这一次会被处理的行，其它行保持原样
        for row in rows:
            row.status = WAITING
            row.detail = ""
            row.percent = 0.0
            row.stage = ""
        self._by_origin = {row.origin: row for row in rows}
        self._by_name = {}
        for row in rows:
            self._by_name.setdefault(guess_name(row.origin), row)
            if row.coser:
                self._by_name.setdefault(row.coser, row)

        self.stages = {key: StageState() for key, _ in STAGES}
        self.progress = 0.0
        self.progress_label = "启动中…"
        self.status_text = "运行中…"
        self.running = True
        self._cancel = pipeline.cancel

        self._worker = threading.Thread(
            target=self._run_pipeline,
            args=(pipeline, spec, self.kind),
            name="pipeline-worker",
            daemon=True,
        )
        self._worker.start()
        self._push_log(
            f"开始处理 {len(rows)} 行（{KIND_LABEL.get(self.kind, self.kind)}）", "info"
        )

    def _live_meta(self, key: str) -> SourceMeta | None:
        """按行标识现查手填资料，供流水线在 worker 线程里读。

        只读不写：UI 线程可能同时在改表格，读到旧值也不影响正确性
        （下游拿到的仍是「用户填过的东西」，只是可能晚一拍生效）。
        """
        row = self._by_origin.get(key) or self._find_by_origin(key)
        if row is None or row.is_blank():
            return None
        return SourceMeta(
            coser=row.coser,
            coser_avatar=row.coser_avatar,
            coser_background=row.coser_background,
            coser_description=row.coser_description,
            work=row.work,
            character=row.character,
            character_description=row.character_description,
            character_background=row.character_background,
            character_avatar=row.character_avatar,
        )

    def _run_pipeline(self, pipeline: Pipeline, spec: JobSpec, kind: str) -> None:
        try:
            pipeline.run(spec, source_kind=kind)
        except Exception as exc:  # noqa: BLE001 - 兜底，避免线程静默死亡
            self.bus.emit(Event.error(f"流水线线程异常: {exc}"))
            self.bus.emit(Event.done(False, {"error": str(exc)}))

    def cancel_job(self, *_args: Any) -> None:
        if self._cancel is None:
            self._push_log("当前没有正在运行的任务", "info")
            return
        self._cancel.cancel()
        self.status_text = "正在取消…"
        self._push_log("已请求取消，等待当前步骤结束…", "warn")

    # ---- Telegram 登录交互 ----

    def _ask_secret(self, label: str, hint: str) -> str:
        """工作线程调用：弹 UI 输入框收验证码 / 密码，阻塞等用户提交。"""
        answer = threading.Event()
        self._auth_answer = answer
        self._auth_value = ""
        self.auth_text = ""
        self.auth_status = hint
        try:
            pz.post(
                lambda: setattr(
                    self,
                    "auth_request",
                    {"label": label, "hint": hint},
                )
            )
        except Exception:  # noqa: BLE001 - 界面已关闭
            return ""
        while not answer.wait(0.2):
            # 用户点了取消（auth_request 被清掉且 answer 尚未 set）或界面关闭
            if self.auth_request is None and not answer.is_set():
                return ""
        self._auth_answer = None
        return self._auth_value

    def request_code(self) -> str:
        return self._ask_secret("验证码", "验证码已发到你的 Telegram，填入后点「确定」")

    def request_password(self) -> str:
        return self._ask_secret("两步验证密码", "账号开启了两步验证，请输入密码")

    def set_auth_text(self, text: str) -> None:
        self.auth_text = text

    def confirm_auth(self, *_args: Any) -> None:
        self._auth_value = str(self.auth_text or "").strip()
        self.auth_request = None
        if self._auth_answer is not None:
            self._auth_answer.set()

    def cancel_auth(self, *_args: Any) -> None:
        self._auth_value = ""
        self.auth_request = None
        if self._auth_answer is not None:
            self._auth_answer.set()

    def test_proxy(self, *_args: Any) -> None:
        """设置页「测试代理」：用表单里的代理连一次 Telegram。

        不保存设置也能测——直接拿表单里的值构造一份临时配置。
        """
        if self.proxy_busy:
            return
        from ..core.proxy import ProxyError, ProxySpec, parse_proxy_url

        raw = str(self.form.get("proxy_host", "") or "").strip()
        port_text = str(self.form.get("proxy_port", "") or "").strip()
        kind = str(self.form.get("proxy_type", "socks5") or "socks5")
        username = str(self.form.get("proxy_username", "") or "")
        password = str(self.form.get("proxy_password", "") or "")
        secret = str(self.form.get("proxy_secret", "") or "").strip()

        spec = ProxySpec(
            kind=kind,
            host=raw,
            port=int(port_text) if port_text.isdigit() else 0,
            username=username,
            password=password,
            secret=secret,
        )
        if not spec.enabled:
            # 也允许直接粘 socks5://user:pass@host:port 这种整串
            try:
                spec = parse_proxy_url(raw)
            except ProxyError as exc:
                self.proxy_status = f"✗ {exc}"
                self._push_log(f"代理未配置：{exc}", "warn")
                return

        self.proxy_busy = True
        self.proxy_status = "正在测试…"

        def work() -> str:
            import requests

            if spec.is_mtproxy:
                # MTProxy 只有 Telethon 能用，用 Telethon 的连接类测
                from telethon.sync import TelegramClient

                client = TelegramClient(
                    str(STATE_DIR / "telegram-proxy-test"),
                    1,
                    "proxy-test",
                    **spec.telethon_kwargs(),
                )
                try:
                    client.connect()
                finally:
                    try:
                        client.disconnect()
                    except Exception:  # noqa: BLE001
                        pass
                return f"MTProxy {spec.host}:{spec.port} 可连通"

            url = "https://api.ipify.org?format=json"
            proxies = spec.requests_proxies()
            response = requests.get(
                url,
                proxies=proxies,
                timeout=15,
                headers={"User-Agent": "cosfan-tool/1.0"},
            )
            if response.status_code != 200:
                raise RuntimeError(f"HTTP {response.status_code}")
            try:
                data = response.json()
            except ValueError:
                return f"代理可连通（{response.status_code}）"
            ip = str(data.get("ip", "")) if isinstance(data, dict) else ""
            return f"代理可连通，出口 IP {ip}" if ip else "代理可连通"

        def done(result: Any, error: Exception | None) -> None:
            self.proxy_busy = False
            if error is not None:
                self.proxy_status = f"✗ {error}"[:160]
                self._push_log(f"代理测试失败：{error}", "error")
                return
            self.proxy_status = f"✓ {result}"[:160]
            self._push_log(f"代理测试通过：{result}", "success")

        self._run_async(work, done)

    def check_telegram_login(self, *_args: Any) -> None:
        """检查 session 是否已登录（只读，不弹窗）。"""
        from ..pipeline.telegram import TelegramError, make_client

        try:
            client = make_client(self.settings)
        except TelegramError as exc:
            self.telegram_status = f"未配置：{exc}"
            self._push_log(f"Telegram 登录检查：{exc}", "warn")
            return
        try:
            client.connect()
            ok = client.is_user_authorized()
            self.telegram_status = "已登录" if ok else "未登录（点「登录」收验证码）"
            self._push_log(f"Telegram 登录状态：{self.telegram_status}", "success" if ok else "warn")
        except Exception as exc:  # noqa: BLE001
            self.telegram_status = f"检查失败：{exc}"
            self._push_log(f"Telegram 登录检查失败：{exc}", "error")
        finally:
            try:
                client.disconnect()
            except Exception:  # noqa: BLE001
                pass

    def login_telegram(self, *_args: Any) -> None:
        """设置页「登录」按钮：读取表单里的凭据，走一次验证码登录。"""
        if self.telegram_busy:
            return
        self.save_settings(quiet=True)
        if not self.settings.telegram_phone.strip():
            self.telegram_status = "请先填手机号"
            self._push_log("Telegram 登录：请先填写手机号", "warn")
            return
        self.telegram_busy = True
        self.telegram_status = "正在发送验证码…"
        self.running = True  # 让 _ask_secret 的等待循环保持有效

        def worker() -> None:
            from ..pipeline.telegram import TelegramError, ensure_authorized, make_client

            client = None
            try:
                client = make_client(self.settings)
                client.connect()
                ensure_authorized(
                    client,
                    self.settings,
                    request_code=self.request_code,
                    request_password=self.request_password,
                    on_log=lambda m: self._push_log(m, "info"),
                )
                self.telegram_status = "已登录"
                self._push_log("Telegram 登录成功，session 已保存", "success")
            except TelegramError as exc:
                self.telegram_status = f"登录失败：{exc}"
                self._push_log(f"Telegram 登录失败：{exc}", "error")
            except Exception as exc:  # noqa: BLE001
                self.telegram_status = f"登录失败：{exc}"
                self._push_log(f"Telegram 登录失败：{exc}", "error")
            finally:
                if client is not None:
                    try:
                        client.disconnect()
                    except Exception:  # noqa: BLE001
                        pass
                self.telegram_busy = False
                self.running = False
                self.auth_request = None

        threading.Thread(target=worker, name="telegram-login", daemon=True).start()

    # ---------------------------------------------------------------- 事件处理

    def update(self, message: Any) -> None:
        if isinstance(message, tuple) and message and message[0] == WAKE[0]:
            events = self.bridge.take()
            if events:
                self._apply_events(events)
            return
        if callable(message):
            message()

    def _apply_events(self, events: list[Event]) -> None:
        for event in events:
            try:
                self._apply_event(event)
            except Exception:  # noqa: BLE001 - 单条事件出错不该毁掉整批
                traceback.print_exc()

    def _apply_event(self, event: Event) -> None:
        payload = event.payload or {}
        kind = event.type

        if kind is EventType.LOG:
            self._push_log(
                str(payload.get("message", "")), event.level.value, source=event.source
            )
            return

        if kind is EventType.STAGE_START:
            stage = str(payload.get("stage", ""))
            label = str(payload.get("label", ""))
            self._set_stage(stage, "running", "进行中…")
            self.progress = 0.0
            self.progress_label = f"{label}…"
            self._row_stage(event.source, stage, "running", "")
            return

        if kind is EventType.STAGE_END:
            stage = str(payload.get("stage", ""))
            status = str(payload.get("status") or ("ok" if payload.get("ok") else "fail"))
            detail = str(payload.get("detail", ""))
            self._set_stage(stage, status, detail)
            self._row_stage(event.source, stage, status, detail)
            return

        if kind is EventType.PROGRESS:
            percent = int(payload.get("percent", 0) or 0)
            self.progress = max(0.0, min(1.0, percent / 100))
            stage = str(payload.get("stage", ""))
            detail = str(payload.get("detail", ""))
            label = dict(STAGES).get(stage, stage)
            if detail:
                self.progress_label = f"{label}：{detail}"
            elif label:
                self.progress_label = label
            return

        if kind is EventType.ITEM:
            name = str(payload.get("name", ""))
            status = str(payload.get("status", ""))
            detail = str(payload.get("detail", ""))
            row = self._row_of(event.source, name)
            if row is None:
                return
            if status == "running":
                row.status = RUNNING
                row.percent = max(row.percent, 0.02)
                self.selected = self.selected or row
            elif status == "ok":
                row.status = DONE
                row.percent = 1.0
                row.detail = detail or row.detail
            else:
                row.status = FAILED
                row.detail = detail or "处理失败"
            return

        if kind is EventType.PLAN:
            self._apply_plan(payload)
            return

        if kind is EventType.META:
            self._apply_meta(event.source, payload)
            return

        if kind is EventType.ERROR:
            self._push_log(f"错误：{payload.get('message', '')}", "error")
            return

        if kind is EventType.DONE:
            self.running = False
            self._cancel = None
            self._worker = None
            ok = bool(payload.get("ok", False))
            summary = payload.get("summary") or {}
            if isinstance(summary, dict):
                # DONE 有三种载荷：summary（跑完）/ error（异常）/ reason（提前终止）
                text = str(
                    summary.get("summary")
                    or summary.get("error")
                    or summary.get("reason")
                    or ""
                )
            else:
                text = str(summary)
            self.progress = 1.0 if ok else self.progress
            self.progress_label = text or ("完成" if ok else "失败")
            self.status_text = ("完成" if ok else f"失败：{text}")[:48]
            for row in self.rows:
                if row.status in (WAITING, COLLECTING, RUNNING):
                    row.status = MISSING
                    row.detail = row.detail or "本次未处理"
            self._push_log(text or ("任务完成" if ok else "任务失败"), "success" if ok else "error")

    def _set_stage(self, stage: str, status: str, detail: str) -> None:
        state = self.stages.get(stage)
        if state is None:
            self.stages[stage] = StageState(status, detail)
            return
        state.status = status
        state.detail = detail

    def _row_stage(self, source: str, stage: str, status: str, detail: str) -> None:
        row = self._row_of(source, "")
        if row is None:
            return
        index = STAGE_KEYS.index(stage) + 1 if stage in STAGE_KEYS else 0
        total = max(1, len(STAGE_KEYS))
        if status == "running":
            row.status = RUNNING
            row.stage = stage
            row.percent = max(row.percent, index / total)
        elif status == "fail":
            row.status = FAILED
            row.detail = detail or f"{dict(STAGES).get(stage, stage)}失败"
        elif status == "ok":
            row.stage = stage
            row.percent = max(row.percent, min(1.0, index / total))
        elif status == "skip":
            row.stage = stage

    # ---------------------------------------------------------------- 展开

    def _apply_plan(self, payload: dict[str, Any]) -> None:
        """一行来源展开成多行：Telegram 频道 → 一个文件一行。

        用户不用等采集跑完才知道总条数，也不会只看到一个总来源。
        原行上手动填过的 coser / 作品 / 角色会带到每一行，
        保证「手填资料优先」这条规则在拆分后仍然成立。
        """
        entries = payload.get("entries")
        if not isinstance(entries, list) or not entries:
            return

        parent_text = str(payload.get("parent") or "").strip()
        parent = self._by_origin.get(parent_text) or self._find_by_origin(parent_text)

        fresh: list[SourceRow] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("key") or "").strip()
            if not key:
                continue
            if key in self._by_origin or self._find_by_origin(key) is not None:
                continue
            row = SourceRow(
                id=self._take_id(),
                origin=key,
                kind="telegram",
                display=str(entry.get("name") or "").strip(),
            )
            if parent is not None:
                for field in INHERIT_FIELDS:
                    setattr(row, field, getattr(parent, field, ""))
            fresh.append(row)

        if not fresh:
            return

        index = self.rows.index(parent) if parent in self.rows else len(self.rows)
        if parent is not None and parent in self.rows:
            self.rows.remove(parent)
            if self.selected is parent:
                self.selected = fresh[0]
        for offset, row in enumerate(fresh):
            self.rows.insert(index + offset, row)
        if self.selected is None:
            self.selected = fresh[0]

        self._reindex()
        self._push_log(
            f"频道已列出 {len(fresh)} 个文件：一行一个，可逐条看采集与打包状态",
            "event",
        )

    def _apply_meta(self, key: str, payload: dict[str, Any]) -> None:
        """回填某一套的 coser / 作品 / 角色（用户手填过的字段不覆盖）。"""
        if not key:
            return
        row = self._by_origin.get(key) or self._find_by_origin(key)
        if row is None:
            return
        # 展开时只写了「作品 #id」占位，详情页解析完才拿到真名
        name = str(payload.get("name") or "").strip()
        if name:
            row.display = name
            self._by_name.setdefault(name, row)
        fields = payload.get("fields")
        if not isinstance(fields, dict):
            return
        for field in ("coser", "work", "character"):
            value = str(fields.get(field) or "").strip()
            if value and not getattr(row, field, "").strip():
                setattr(row, field, value)
                self._by_name.setdefault(value, row)

    def _reindex(self) -> None:
        """重建 origin / name 索引：展开、删除后都要调。"""
        self._by_origin = {}
        self._by_name = {}
        for row in self.rows:
            if row.origin:
                self._by_origin.setdefault(row.origin, row)
            for key in (guess_name(row.origin), row.display, row.coser):
                if key:
                    self._by_name.setdefault(key, row)

    def _row_of(self, source: str, name: str) -> SourceRow | None:
        """事件里的 source / name → 表格行。

        正常路径走 start_job 建好的索引；索引为空（比如直接给队列喂事件）
        时退回线性查找，保证事件不会因为没有索引而丢掉。
        """
        if not self._by_origin:
            if source:
                row = self._find_by_origin(source)
                if row is not None:
                    return row
            for row in self.rows:
                if source and source in (row.coser, row.work, row.character):
                    return row
                if name and name in (row.coser, row.work, row.character, guess_name(row.origin)):
                    return row
            return None
        if source:
            row = self._by_origin.get(source) or self._by_name.get(source)
            if row is not None:
                return row
        if name:
            return self._by_name.get(name)
        return None

    # ---------------------------------------------------------------- 日志

    def _push_log(self, message: str, level: str = "info", *, source: str = "") -> None:
        if not message:
            return
        self._log_seq += 1
        self.log_entries.append(
            ui.LogEntry(
                level=LOG_LEVEL.get(level, "info"),
                text=message,
                source=self._source_label(source),
                id=self._log_seq,
            )
        )
        if len(self.log_entries) > LOG_LIMIT:
            del self.log_entries[: len(self.log_entries) - LOG_LIMIT]

    def _source_label(self, source: str) -> str:
        if not source:
            return ""
        row = self._row_of(source, "")
        if row is not None:
            return row.short_origin(30)
        return guess_name(source)[:30]

    def log_sources(self) -> list[tuple[str, str]]:
        seen: dict[str, str] = {}
        for row in self.rows:
            label = row.short_origin(30)
            if label and label not in seen and len(seen) < LOG_SOURCE_LIMIT:
                seen[label] = label
        return [(label, label) for label in seen]

    def log_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for entry in self.log_entries:
            counts[entry.level] = counts.get(entry.level, 0) + 1
        return counts

    def set_log_query(self, text: str) -> None:
        self.log_query = text

    def set_log_source(self, source: Any) -> None:
        self.log_source = None if source is None else str(source)

    def toggle_level(self, level: str) -> None:
        if level in self.hidden_levels:
            self.hidden_levels.discard(level)
        else:
            self.hidden_levels.add(level)

    def clear_logs(self, *_args: Any) -> None:
        self.log_entries.clear()
        self._push_log("日志已清空", "info")

    def copy_logs(self, *_args: Any) -> Any:
        text = "\n".join(entry.line(details=False) for entry in self.log_entries)
        if not text:
            self._push_log("没有可复制的日志", "warn")
            return None
        return pz.Clipboard.copy(text)

    def export_logs(self, *_args: Any) -> Any:
        text = "\n".join(entry.line() for entry in self.log_entries) or "(空)"
        dialog = pz.FileDialog(
            "save",
            title="导出日志",
            file_name=f"cosfan-log-{time.strftime('%Y%m%d-%H%M%S')}.txt",
            filters=[("文本文件", ["txt"])],
            on_chosen=partial(self._write_log, text=text),
        )
        return dialog.show()

    def _write_log(self, path: Any, *, text: str) -> None:
        try:
            Path(str(path)).write_text(text, encoding="utf-8")
            self._push_log(f"日志已导出: {path}", "success")
        except OSError as exc:
            self._push_log(f"导出失败: {exc}", "error")

    # ---------------------------------------------------------------- 设置

    def _load_form(self) -> None:
        s = self.settings
        self.form = {
            "work_dir": s.work_dir,
            "output_dir": s.output_dir,
            "archive_password": s.archive_password,
            "zstd_level": str(s.zstd_level),
            "lz4_level": str(s.lz4_level),
            "fallback_category": s.fallback_category,
            "rename_padding": str(s.rename_padding),
            "avif_max_size": str(s.avif_max_size),
            "avif_crf": str(s.avif_crf),
            "avif_speed": str(s.avif_speed),
            "avif_workers": str(s.avif_workers),
            "exif_mode": s.exif_mode or "strip",
            "site_base_url": s.site_base_url,
            "site_token": s.site_token,
            "site_default_category": s.site_default_category,
            "site_upload_workers": str(s.site_upload_workers),
            "site_title_template": s.site_title_template,
            "site_content_template": s.site_content_template,
            "share_password": s.share_password,
            "share_platform": s.share_platform,
            "telegram_api_id": s.telegram_api_id,
            "telegram_api_hash": s.telegram_api_hash,
            "telegram_phone": s.telegram_phone,
            "telegram_channel_limit": str(s.telegram_channel_limit),
            "terabox_cookie": s.terabox_cookie,
            "proxy_type": s.proxy_type or "socks5",
            "proxy_host": s.proxy_host,
            "proxy_port": str(s.proxy_port or ""),
            "proxy_username": s.proxy_username,
            "proxy_password": s.proxy_password,
            "proxy_secret": s.proxy_secret,
            "proxy_scope": s.proxy_scope or "telegram",
            "download_retries": str(s.download_retries),
            "upload_retries": str(s.upload_retries),
            "chunk_size_mb": str(s.chunk_size_mb),
        }
        self.flags = {
            name: bool(getattr(s, name))
            for name in (
                "encrypt_header",
                "prune_empty_dirs",
                "rename_before_flatten",
                "avif_enabled",
                "exif_rotate",
                "exif_strip_preview",
                "site_enabled",
                "site_auto_publish",
                "site_nsfw",
                "share_permanent",
                "telegram_skip_downloaded",
                "cleanup_after_pack",
            )
        }
        self.lists = {
            "password_list": list(s.password_list),
            "ad_patterns": list(s.ad_patterns),
            "keep_dirs": list(s.keep_dirs),
        }
        self.storage_items = {}
        for adapter in available_kinds():
            account = next(
                (item for item in s.storages if item.kind == adapter.kind), None
            )
            self.storage_items[adapter.kind] = {
                "display_name": getattr(adapter, "label", adapter.kind),
                "enabled": bool(account.enabled) if account else False,
                "remote_dir": (account.remote_dir if account else "/") or "/",
                "credentials": dict(account.credentials) if account else {},
            }

    def set_form(self, key: str, value: Any) -> None:
        self.form[key] = str(value)

    def set_flag(self, key: str, value: Any) -> None:
        self.flags[key] = bool(value)

    def set_list(self, key: str, values: Any) -> None:
        self.lists[key] = [str(item) for item in (values or [])]

    def set_storage_enabled(self, kind: str, value: Any) -> None:
        self.storage_items.setdefault(kind, {})["enabled"] = bool(value)

    def set_storage_field(self, kind: str, key: str, value: Any) -> None:
        item = self.storage_items.setdefault(kind, {"credentials": {}})
        if key == "__remote_dir__":
            item["remote_dir"] = str(value)
            return
        item.setdefault("credentials", {})[key] = str(value)

    def save_settings(self, *_args: Any, quiet: bool = False) -> None:
        """表单 + 存储 + 主题一起落盘。"""
        from .views.common import int_of

        s = self.settings
        f = self.form
        try:
            s.work_dir = f.get("work_dir") or s.work_dir
            s.output_dir = f.get("output_dir") or s.output_dir
            s.archive_password = f.get("archive_password", "")
            s.encrypt_header = self.flags.get("encrypt_header", s.encrypt_header)
            s.zstd_level = int_of(f.get("zstd_level", ""), s.zstd_level, 1, 22)
            s.lz4_level = int_of(f.get("lz4_level", ""), s.lz4_level, 1, 12)

            s.password_list = list(self.lists.get("password_list", []))
            s.ad_patterns = list(self.lists.get("ad_patterns", [])) or list(DEFAULT_AD_PATTERNS)
            s.prune_empty_dirs = self.flags.get("prune_empty_dirs", s.prune_empty_dirs)

            s.keep_dirs = list(self.lists.get("keep_dirs", [])) or list(DEFAULT_KEEP_DIRS)
            s.fallback_category = f.get("fallback_category") or "其他"
            s.rename_padding = int_of(f.get("rename_padding", ""), s.rename_padding, 1, 8)
            s.rename_before_flatten = self.flags.get(
                "rename_before_flatten", s.rename_before_flatten
            )

            s.download_retries = int_of(f.get("download_retries", ""), s.download_retries, 0, 10)
            s.upload_retries = int_of(f.get("upload_retries", ""), s.upload_retries, 0, 10)
            s.chunk_size_mb = int_of(f.get("chunk_size_mb", ""), s.chunk_size_mb, 1, 64)
            s.cleanup_after_pack = self.flags.get(
                "cleanup_after_pack", s.cleanup_after_pack
            )

            s.avif_enabled = self.flags.get("avif_enabled", s.avif_enabled)
            s.avif_max_size = int_of(f.get("avif_max_size", ""), s.avif_max_size, 320, 8192)
            s.avif_crf = int_of(f.get("avif_crf", ""), s.avif_crf, 0, 63)
            s.avif_speed = int_of(f.get("avif_speed", ""), s.avif_speed, 0, 8)
            s.avif_workers = int_of(f.get("avif_workers", ""), s.avif_workers, 1, 8)

            s.exif_mode = f.get("exif_mode", "strip") or "strip"
            s.exif_rotate = self.flags.get("exif_rotate", s.exif_rotate)
            s.exif_strip_preview = self.flags.get(
                "exif_strip_preview", s.exif_strip_preview
            )

            s.site_enabled = self.flags.get("site_enabled", s.site_enabled)
            s.site_base_url = f.get("site_base_url", "").strip()
            s.site_token = f.get("site_token", "").strip()
            s.site_default_category = f.get("site_default_category") or "综合"
            s.site_upload_workers = int_of(
                f.get("site_upload_workers", ""), s.site_upload_workers, 1, 8
            )
            s.site_auto_publish = self.flags.get("site_auto_publish", s.site_auto_publish)
            s.site_nsfw = self.flags.get("site_nsfw", s.site_nsfw)
            s.site_title_template = f.get("site_title_template", "").strip()
            s.site_content_template = f.get("site_content_template", "")

            s.share_permanent = self.flags.get("share_permanent", s.share_permanent)
            s.share_password = f.get("share_password", "").strip()
            s.share_platform = f.get("share_platform", "")

            s.telegram_api_id = f.get("telegram_api_id", "").strip()
            s.telegram_api_hash = f.get("telegram_api_hash", "").strip()
            s.telegram_phone = f.get("telegram_phone", "").strip()
            s.telegram_channel_limit = int_of(
                f.get("telegram_channel_limit", ""), s.telegram_channel_limit, 1, 500
            )
            s.telegram_skip_downloaded = self.flags.get(
                "telegram_skip_downloaded", s.telegram_skip_downloaded
            )
            s.terabox_cookie = f.get("terabox_cookie", "").strip()

            s.proxy_type = f.get("proxy_type", "socks5") or "socks5"
            s.proxy_host = f.get("proxy_host", "").strip()
            s.proxy_port = int_of(f.get("proxy_port", ""), s.proxy_port, 0, 65535)
            s.proxy_username = f.get("proxy_username", "").strip()
            s.proxy_password = f.get("proxy_password", "")
            s.proxy_secret = f.get("proxy_secret", "").strip()
            s.proxy_scope = f.get("proxy_scope", "telegram") or "telegram"

            s.storages = self._collect_storages()
            persist_settings(s)
            if not quiet:
                self._push_log("设置已保存", "success")
        except Exception as exc:  # noqa: BLE001 - 保存失败不该打断操作
            self._push_log(f"保存设置失败: {exc}", "error")

    def _collect_storages(self) -> list[Any]:
        from ..core.config import StorageAccount

        accounts = []
        for adapter in available_kinds():
            item = self.storage_items.get(adapter.kind) or {}
            accounts.append(
                StorageAccount(
                    kind=adapter.kind,
                    display_name=item.get("display_name") or getattr(adapter, "label", adapter.kind),
                    enabled=bool(item.get("enabled")),
                    remote_dir=str(item.get("remote_dir") or "/"),
                    credentials={
                        key: str(value)
                        for key, value in dict(item.get("credentials") or {}).items()
                    },
                )
            )
        return accounts

    def reset_form(self, *_args: Any) -> None:
        theme = self.settings.theme
        defaults = AppSettings()
        self.settings.work_dir = defaults.work_dir
        self.settings.output_dir = defaults.output_dir
        keep_storages = list(self.settings.storages)
        self.settings = defaults
        self.settings.storages = keep_storages
        self.settings.theme = theme
        self.form_epoch += 1
        self._load_form()
        self._push_log("已恢复默认值，记得点「保存设置」", "warn")

    def refresh_toolchain(self, *_args: Any) -> None:
        status = probe_toolchain()
        lines = [
            f"7z      {'✓ ' + str(status.sevenzip.path) if status.sevenzip else '✗ 未找到'}",
            f"ffmpeg  {'✓ ' + str(status.ffmpeg.path) if status.ffmpeg else '✗ 未找到（非必需）'}",
            f"ffprobe {'✓ ' + str(status.ffprobe.path) if status.ffprobe else '✗ 未找到（非必需）'}",
        ]
        self.toolchain_text = "\n".join(lines)
        if not status.ready:
            self.status_text = "⚠ 未找到 7z，无法打包"

    # ---------------------------------------------------------------- 设置分段

    def set_settings_section(self, key: str) -> None:
        self.settings_section = key

    # ---------------------------------------------------------------- 存储 / 站点探测

    def storage_status_tint(self, kind: str) -> str:
        return self.storage_tint.get(kind, "hint")

    def test_storage(self, kind: str, *_args: Any) -> None:
        item = self.storage_items.get(kind) or {}
        self.storage_busy[kind] = True
        self.storage_status[kind] = "正在检查…"
        self.storage_tint[kind] = "hint"

        from ..core.config import StorageAccount

        snapshot = StorageAccount(
            kind=kind,
            display_name=str(item.get("display_name") or kind),
            enabled=True,
            remote_dir=str(item.get("remote_dir") or "/"),
            credentials={k: str(v) for k, v in dict(item.get("credentials") or {}).items()},
        )

        def work() -> str:
            adapter = create_storage(snapshot, proxy=self._http_proxy())
            try:
                adapter.check()
                return ""
            finally:
                adapter.close()

        self._run_async(work, partial(self._on_storage_checked, kind))

    def _on_storage_checked(self, kind: str, result: Any, error: Exception | None) -> None:
        self.storage_busy[kind] = False
        if error is not None:
            self.storage_status[kind] = f"✗ {error}"
            self.storage_tint[kind] = "error"
            self._push_log(f"{kind} 连接失败: {error}", "error")
            return
        self.storage_status[kind] = "✓ 凭据可用"
        self.storage_tint[kind] = "success"
        self._push_log(f"{kind} 凭据可用", "success")

    def test_site(self, *_args: Any) -> None:
        url = self.form.get("site_base_url", "").strip()
        token = self.form.get("site_token", "").strip()
        if not url or not token:
            self.site_status = "先填站点地址和密钥"
            return
        self.site_busy = True
        self.site_status = "正在连接…"

        def work() -> str:
            return SiteClient(url, token, proxy=self._http_proxy()).check()

        def done(result: Any, error: Exception | None) -> None:
            self.site_busy = False
            if error is not None:
                self.site_status = f"✗ {error}"[:160]
                return
            self.site_status = f"✓ {result}"[:160]

        self._run_async(work, done)

    # ---------------------------------------------------------------- 批量导入

    def open_bulk(self, *_args: Any) -> None:
        self.bulk_open = True
        self.bulk_text = ""

    def close_bulk(self, *_args: Any) -> None:
        self.bulk_open = False

    def import_bulk(self, *_args: Any) -> None:
        text = self.bulk_text
        self.bulk_open = False
        self._add_rows([text])

    # ---------------------------------------------------------------- 异步执行

    def _run_async(self, fn: Any, done: Any) -> None:
        """后台跑一个阻塞调用，回到 UI 线程再交给 done(result, error)。"""

        def worker() -> None:
            try:
                result = fn()
                error: Exception | None = None
            except Exception as exc:  # noqa: BLE001 - 交给回调展示
                result, error = None, exc
            try:
                pz.post(lambda: done(result, error))
            except Exception:  # noqa: BLE001 - 窗口已关闭
                pass

        threading.Thread(target=worker, name="ui-async", daemon=True).start()


def main() -> None:
    """GUI 入口。"""
    pz.run(CollectionApp)


__all__ = ["CollectionApp", "main"]
