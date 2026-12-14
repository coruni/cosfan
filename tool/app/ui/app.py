"""应用外壳：侧边栏导航、页面容器、流水线线程调度。

线程模型
--------
`pipeline.run()` 跑在后台线程里，通过 EventBus 发事件。
**Tk 控件只能在主线程碰**，所以订阅者只做一件事：把事件丢进队列，
由主线程定时 `_drain_queue()` 取出来刷新界面。

为什么不直接在订阅者里 `self.after(0, ...)`：
`after` 本身不是跨线程安全的，在部分 Tk 构建下从非主线程调用会偶发卡死。
队列 + 轮询虽然多几十毫秒延迟，但行为确定。

页面按需构建
------------
四页全部预建要两秒多（CustomTkinter 每个控件都有画布开销），
而用户一进来只会看流水线页。所以页面在第一次切换过去时才创建，
主题切换时也只重建当前页——代价是必须把「页面状态」和「运行状态」分开存：
阶段状态与进度记在 controller 里，页面重建后由它回填。
"""

from __future__ import annotations

import queue
import threading
import time
import tkinter as tk
import traceback
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import customtkinter as ctk

from ..core.config import (
    AppSettings,
    JobSpec,
    SourceMeta,
    load_settings,
    save_settings as persist_settings,
)
from ..core.events import Event, EventBus, EventType, Level
from ..core.logging_setup import setup_logging
from ..pipeline.runner import Pipeline
from .pages import LogPage, PipelinePage, SettingsPage, StoragePage
from .theme import DARK, LIGHT, METRICS, Palette, clear_font_cache, ui_font
from .window import BorderlessWindow

#: 侧边栏条目：(键, 名称, 图标)
NAV_ITEMS: list[tuple[str, str, str]] = [
    ("pipeline", "流水线", "▸"),
    ("storage", "存储", "▤"),
    ("settings", "设置", "⚙"),
    ("log", "日志", "▦"),
]

#: 页面工厂。放到模块级，`_ensure_page` 才能在需要时才调用。
PAGE_FACTORIES: dict[str, type] = {
    "pipeline": PipelinePage,
    "storage": StoragePage,
    "settings": SettingsPage,
    "log": LogPage,
}

#: 历史日志上限，避免长时间运行吃内存
HISTORY_LIMIT = 5_000

#: 页面重建时回填的日志条数。全量重放是切页卡顿的主要来源，
#: 用户真正需要的只是「最近发生了什么」。
PIPELINE_LOG_BACKFILL = 300
LOG_BACKFILL = 500

#: 日志事件轮询间隔（毫秒）。60ms 足够跟手，又不至于空转。
DRAIN_INTERVAL_MS = 60
#: 单次最多处理的事件数，防止积压时一口气卡住主线程
DRAIN_BATCH = 2_000


@dataclass
class LogRecord:
    """一条已发生过的日志，供日志页回放与过滤。"""

    message: str
    level: str = "info"
    timestamp: float = field(default_factory=time.time)


class NavButton(ctk.CTkButton):
    """侧边栏按钮。选中态由 controller 统一刷新。"""

    def __init__(self, master: tk.Misc, *, palette: Palette, icon: str, label: str, command) -> None:
        super().__init__(
            master,
            text=f"  {icon}   {label}",
            anchor="w",
            height=38,
            corner_radius=METRICS.radius_sm,
            fg_color="transparent",
            hover_color=palette.hover,
            text_color=palette.text_muted,
            font=ui_font(13),
            command=command,
        )


class AppController(BorderlessWindow):
    """主窗口 + 控制器。"""

    def __init__(self) -> None:
        # 新窗口意味着新的 Tcl 解释器，之前缓存的字体对象已经失效
        clear_font_cache()

        self.settings: AppSettings = load_settings()
        self.palette: Palette = LIGHT if self.settings.theme == "light" else DARK

        self.bus = EventBus()
        self.history: list[LogRecord] = []
        self._queue: queue.Queue[tuple[str, Any]] = queue.Queue()

        self._pages: dict[str, ctk.CTkFrame] = {}
        self._nav_buttons: dict[str, NavButton] = {}
        self._current = "pipeline"

        # 运行态与主题无关，切主题重建界面后靠它们回填
        self._stage_state: dict[str, tuple[str, str]] = {}
        self._progress_state: tuple[int, str] = (0, "就绪")
        self._status_text = "就绪"
        #: 流水线页的输入（来源、目录、手填资料），换主题时先抓取再回填
        self.pipeline_state: dict[str, Any] = {}

        self._worker: threading.Thread | None = None
        self._cancel_token = None

        # 事件总线要在建界面之前就接好，否则启动阶段的日志会丢
        setup_logging(self.bus)
        self.bus.subscribe(self._on_bus_event)

        super().__init__(
            title="文章处理工具",
            size=(1240, 800),
            min_size=(980, 640),
            palette=self.palette,
        )

        ctk.set_appearance_mode("light" if self.settings.theme == "light" else "dark")

        # Tk.__init__ 会装一个默认实现，所以必须在 super().__init__ 之后覆盖
        self.report_callback_exception = self._on_tk_exception

        self._build_body()
        self._select("pipeline")
        self._bind_shortcuts()
        self.after(60, self._drain_queue)

        self.log(f"工作目录: {self.settings.work_dir}", "debug")

    # ---------------------------------------------------------------- 回调异常

    def _on_tk_exception(self, exc_type, exc, tb) -> None:
        """Tk 回调里未捕获的异常统一走这里。

        换主题会把整棵控件树销毁重建，而 `after()` 排队的回调是挂在 Tk
        解释器上的，不会随控件一起取消。于是旧控件的延迟回调会拿着已经
        失效的窗口名去操作，抛 `bad window path name` / `invalid command
        name`。这类必然发生、又没有任何后果的报错不该刷一屏红色栈。
        """
        message = str(exc)
        if issubclass(exc_type, tk.TclError) and (
            "bad window path name" in message
            or "invalid command name" in message
            or "application has been destroyed" in message
        ):
            return
        traceback.print_exception(exc_type, exc, tb)

    # ---------------------------------------------------------------- 布局

    def _build_body(self) -> None:
        p = self.palette
        self.body.grid_columnconfigure(0, weight=0, minsize=METRICS.sidebar_width)
        self.body.grid_columnconfigure(1, weight=1)
        self.body.grid_rowconfigure(0, weight=1)

        self._build_sidebar()

        self._content = ctk.CTkFrame(self.body, fg_color=p.bg, corner_radius=0)
        self._content.grid(row=0, column=1, sticky="nsew", padx=(0, METRICS.pad), pady=METRICS.pad)
        self._content.grid_rowconfigure(0, weight=1)
        self._content.grid_columnconfigure(0, weight=1)

    def _build_sidebar(self) -> None:
        p = self.palette

        sidebar = ctk.CTkFrame(
            self.body,
            width=METRICS.sidebar_width,
            corner_radius=0,
            fg_color=p.surface,
        )
        sidebar.grid(row=0, column=0, sticky="nsew")
        sidebar.grid_propagate(False)

        # 应用名已经在标题栏里了，这里只放一句定位说明，避免重名
        ctk.CTkLabel(
            sidebar,
            text="采集 · 解压 · 整理 · 打包 · 上传",
            font=ui_font(10),
            text_color=p.text_dim,
            anchor="w",
        ).pack(fill="x", padx=METRICS.pad, pady=(METRICS.pad, METRICS.pad))

        nav = ctk.CTkFrame(sidebar, fg_color="transparent")
        nav.pack(fill="x", padx=METRICS.pad_sm)

        for key, label, icon in NAV_ITEMS:
            button = NavButton(
                nav,
                palette=p,
                icon=icon,
                label=label,
                command=lambda k=key: self._select(k),
            )
            button.pack(fill="x", pady=1)
            self._nav_buttons[key] = button

        # --- 底部状态区
        footer = ctk.CTkFrame(sidebar, fg_color="transparent")
        footer.pack(side="bottom", fill="x", padx=METRICS.pad, pady=METRICS.pad)

        # CTkSwitch 在 125% DPI 下会被压成一条细线（内部画布缩放后裁剪），
        # 换成分段按钮：体积小、状态明确、不受缩放影响。
        ctk.CTkLabel(
            footer, text="主题", font=ui_font(10), text_color=p.text_dim, anchor="w"
        ).pack(fill="x", pady=(0, 4))

        self.theme_switch = ctk.CTkSegmentedButton(
            footer,
            values=["深色", "浅色"],
            height=26,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            selected_color=p.accent_dim,
            selected_hover_color=p.accent_dim,
            unselected_color=p.surface_alt,
            unselected_hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=self._on_theme_pick,
        )
        self.theme_switch.pack(fill="x", pady=(0, 12))
        self.theme_switch.set("浅色" if self.settings.theme == "light" else "深色")

        self.status_label = ctk.CTkLabel(
            footer,
            text=self._status_text,
            font=ui_font(10),
            text_color=p.text_dim,
            anchor="w",
            justify="left",
            wraplength=METRICS.sidebar_width - 2 * METRICS.pad,
        )
        self.status_label.pack(fill="x")

        from ..core.binaries import probe_toolchain

        if not probe_toolchain().ready:
            self._status_text = "⚠ 未找到 7z"
            self.status_label.configure(text=self._status_text, text_color=p.error)

    def _bind_shortcuts(self) -> None:
        for index, (key, _label, _icon) in enumerate(NAV_ITEMS, start=1):
            self.bind_all(f"<Control-Key-{index}>", lambda _e, k=key: self._select(k))

    # ---------------------------------------------------------------- 导航

    def _ensure_page(self, name: str) -> ctk.CTkFrame | None:
        """按需创建页面，并回填已有状态。"""
        page = self._pages.get(name)
        if page is not None:
            return page

        factory = PAGE_FACTORIES.get(name)
        if factory is None:
            return None

        page = factory(self._content, self)
        page.grid(row=0, column=0, sticky="nsew")
        # 建好立刻收起：所有页面叠在同一格时，Tk 会对每一页都做布局计算，
        # 页面越多切页越慢。收起后只有当前页参与布局。
        page.grid_remove()
        self._pages[name] = page
        self._fill_page(name)
        return page

    def _fill_page(self, name: str) -> None:
        """页面刚建出来时，把历史日志与运行状态补上。"""
        page = self._pages.get(name)

        if name == "pipeline" and page is not None:
            page.clear_log()  # type: ignore[attr-defined]
            # 只回填最近一段：历史几千条时全量重放会让首次切页卡住
            for record in self.history[-PIPELINE_LOG_BACKFILL:]:
                page.on_log(record.message, record.level)  # type: ignore[attr-defined]
            for stage, (status, detail) in self._stage_state.items():
                row = page.stage_rows.get(stage)  # type: ignore[attr-defined]
                if row is not None:
                    row.update_state(status, detail)
            percent, label = self._progress_state
            page.on_progress(percent)  # type: ignore[attr-defined]
            page.progress_label.configure(text=label)  # type: ignore[attr-defined]

        elif name == "log" and page is not None:
            page.render(limit=LOG_BACKFILL)  # type: ignore[attr-defined]

    def _select(self, name: str) -> None:
        page = self._ensure_page(name)
        if page is None:
            return

        if self._current and self._current != name:
            previous = self._pages.get(self._current)
            if previous is not None and previous is not page:
                previous.grid_remove()

        page.grid()
        page.tkraise()
        self._current = name

        for key, button in self._nav_buttons.items():
            selected = key == name
            button.configure(
                fg_color=self.palette.surface_alt if selected else "transparent",
                text_color=self.palette.text if selected else self.palette.text_muted,
            )

    # ---------------------------------------------------------------- 主题

    def _on_theme_pick(self, value: str) -> None:
        self.set_theme("light" if value == "浅色" else "dark")

    def set_theme(self, name: str) -> None:
        """切换主题：先收回配置，再重建控件树。

        CustomTkinter 的颜色在构造时就写死了，没有运行时换色接口，
        所以换主题只能重建。为了不让四页全部重建（要两秒多），
        这里把所有页面丢掉，只重建当前这一页，其余等用户点过去再建。
        """
        if name == self.settings.theme:
            return

        # 顺序很重要：先改值再保存。
        # 反过来的话写进文件的是**旧**主题，下次启动又变回去。
        self.settings.theme = name
        self.save_settings()

        self.palette = LIGHT if name == "light" else DARK
        ctk.set_appearance_mode("light" if name == "light" else "dark")
        self.configure(fg_color=self.palette.bg)

        # 先把已排队的 0 延迟回调跑掉，再拆外壳，能少一批“控件已销毁”的报错
        self.update_idletasks()

        # 换主题会销毁页面；先把流水线页里用户填的内容抓出来，重建后原样放回
        self.capture_pipeline_state()

        current = self._current
        # 页面都挂在旧 body 上，会随 _build_shell() 拆外壳一起销毁。
        # 这里只清引用：若再逐个 destroy，第二次切换就会撞上已拆掉的控件抛 TclError。
        self._pages.clear()
        self._nav_buttons.clear()

        self._build_shell()
        self._bind_drag()
        self._build_body()
        self._select(current)
        self.after(20, self._layout_grips)

    def capture_pipeline_state(self) -> None:
        """在页面销毁前抓取流水线页的输入，供换主题重建后回填。"""
        page = self._pages.get("pipeline")
        capture = getattr(page, "capture_state", None)
        if page is None or capture is None:
            return
        try:
            self.pipeline_state = dict(capture())
        except Exception:  # noqa: BLE001 - 抓取失败不应影响换主题
            pass

    # ---------------------------------------------------------------- 设置

    def apply_common_settings(
        self,
        *,
        work_dir: str = "",
        output_dir: str = "",
        archive_password: str | None = None,
    ) -> None:
        """同步「流水线页和设置页都有的那几项」。

        这两个页面上都有目录与打包密码。如果只改 settings 对象，
        紧接着的 save_settings() 会被设置页上那些**没刷新过**的输入框覆盖回去，
        所以必须回写一遍控件，让两个页面看到同一份值。
        """
        if work_dir:
            self.settings.work_dir = work_dir
        if output_dir:
            self.settings.output_dir = output_dir
        if archive_password is not None:
            self.settings.archive_password = archive_password

        settings_page = self._pages.get("settings")
        if settings_page is not None:
            settings_page.set_paths(  # type: ignore[attr-defined]
                work_dir=work_dir or None,
                output_dir=output_dir or None,
                archive_password=archive_password,
            )
        self.save_settings()

    def save_settings(self) -> None:
        """把已建页面上的当前值收回 settings 并落盘。

        只处理**已经创建**的页面：没建的页面没有用户输入，
        它的值本来就等于 settings，不需要（也不该）参与覆盖。
        """
        settings_page = self._pages.get("settings")
        storage_page = self._pages.get("storage")
        try:
            if settings_page is not None:
                # 卡片是分帧建的，保存前必须补齐，否则读到的是半截表单
                settings_page.ensure_ready()  # type: ignore[attr-defined]
                settings_page.apply_to(self.settings)  # type: ignore[attr-defined]
            if storage_page is not None:
                storage_page.ensure_ready()  # type: ignore[attr-defined]
                self.settings.storages = storage_page.collect()  # type: ignore[attr-defined]
            persist_settings(self.settings)
        except Exception as exc:  # noqa: BLE001 - 保存失败不该打断操作
            self.log(f"保存设置失败: {exc}", "error")

    # ---------------------------------------------------------------- 日志

    def log(self, message: str, level: str | Level = "info") -> None:
        """任意线程可用：投进队列，主线程渲染。"""
        lvl = level if isinstance(level, Level) else Level(str(level))
        self._queue.put(("event", Event.log(message, lvl)))

    def clear_history(self) -> None:
        self.history.clear()
        page = self._pages.get("pipeline")
        if page is not None:
            page.clear_log()  # type: ignore[attr-defined]
        log_page = self._pages.get("log")
        if log_page is not None:
            log_page.render()  # type: ignore[attr-defined]

    def _record(self, message: str, level: str) -> None:
        record = LogRecord(message=message, level=level)
        self.history.append(record)
        if len(self.history) > HISTORY_LIMIT:
            del self.history[: len(self.history) - HISTORY_LIMIT]

        pipeline_page = self._pages.get("pipeline")
        if pipeline_page is not None:
            pipeline_page.on_log(message, level)  # type: ignore[attr-defined]
        if self._current == "log":
            log_page = self._pages.get("log")
            if log_page is not None:
                log_page.append(record)  # type: ignore[attr-defined]

    # ---------------------------------------------------------------- 事件桥

    def _on_bus_event(self, event: Event) -> None:
        """订阅者。可能在后台线程，所以只入队。"""
        self._queue.put(("event", event))

    def _drain_queue(self) -> None:
        batch: list[Event] = []
        callbacks: list[tuple[Callable[..., None], Any, Exception | None]] = []
        finished = False
        try:
            for _ in range(DRAIN_BATCH):
                kind, payload = self._queue.get_nowait()
                if kind == "event":
                    batch.append(payload)
                elif kind == "callback":
                    callbacks.append(payload)
                elif kind == "finished":
                    finished = True
        except queue.Empty:
            pass
        except tk.TclError:
            return  # 窗口已销毁

        if batch:
            # 日志单独批量处理：一条日志两次 Text 写入，
            # 流水线一秒几十条时逐条刷是最大的卡顿源。
            logs = [event for event in batch if event.type is EventType.LOG]
            others = [event for event in batch if event.type is not EventType.LOG]
            for event in others:
                self._apply_event(event)
            if logs:
                self._apply_logs(logs)

        # 后台查询（站点资料等）的回调：仍在主线程执行，回调里可以直接碰控件
        for callback, result, error in callbacks:
            try:
                callback(result, error)
            except Exception:  # noqa: BLE001 - 单个回调失败不影响轮询
                traceback.print_exc()

        if finished:
            self._on_worker_finished()

        try:
            self.after(DRAIN_INTERVAL_MS, self._drain_queue)
        except tk.TclError:
            pass

    def run_async(
        self,
        fn: Callable[[], Any],
        on_done: Callable[[Any, Exception | None], None],
    ) -> None:
        """后台执行一个阻塞调用，完成后在主线程回调。

        用于站点查询这类网络请求：不能占用 Tk 主线程，也不能在子线程里碰控件。
        """

        def worker() -> None:
            try:
                result = fn()
            except Exception as exc:  # noqa: BLE001 - 交给回调展示
                self._queue.put(("callback", (on_done, None, exc)))
                return
            self._queue.put(("callback", (on_done, result, None)))

        threading.Thread(target=worker, name="app-async", daemon=True).start()

    def request_gallery_link(
        self, gallery_id: int, download_url: str, *, cancel=None
    ) -> str:
        """图站下载页过验证后，从界面弹窗读用户粘贴的网盘链接。

        由流水线工作线程调用：通过既有队列把弹窗请求交给 Tk 主线程，
        等用户确认/取消后返回。
        """
        done = threading.Event()
        holder = {"link": ""}

        def show(_result: Any = None, _error: Exception | None = None) -> None:
            from .pages.link_dialog import prompt_download_link

            try:
                holder["link"] = prompt_download_link(
                    self,
                    palette=self.palette,
                    gallery_id=gallery_id,
                    download_url=download_url,
                    cancel=cancel,
                )
            except Exception:  # noqa: BLE001 - 弹窗异常按跳过处理
                holder["link"] = ""
            finally:
                done.set()

        self._queue.put(("callback", (show, None, None)))
        while not done.wait(0.25):
            if cancel is not None and cancel.cancelled:
                return ""
        return holder["link"]

    def _apply_logs(self, events: list[Event]) -> None:
        """一批日志合并写入。"""
        items: list[tuple[str, str]] = []
        records: list[LogRecord] = []
        for event in events:
            message = str((event.payload or {}).get("message", ""))
            level = event.level.value
            records.append(LogRecord(message=message, level=level))
            items.append((message, level))

        self.history.extend(records)
        if len(self.history) > HISTORY_LIMIT:
            del self.history[: len(self.history) - HISTORY_LIMIT]

        pipeline_page = self._pages.get("pipeline")
        if pipeline_page is not None:
            pipeline_page.on_log_many(items)  # type: ignore[attr-defined]

        # 日志页不可见时完全不画：切过去时 _fill_page 会重建最近一段
        if self._current == "log":
            log_page = self._pages.get("log")
            if log_page is not None:
                log_page.append_many(records)  # type: ignore[attr-defined]

    def _apply_event(self, event: Event) -> None:
        payload = event.payload or {}
        page = self._pages.get("pipeline")

        if event.type is EventType.LOG:
            self._record(str(payload.get("message", "")), event.level.value)
            return

        if event.type is EventType.STAGE_START:
            stage = str(payload.get("stage", ""))
            label = str(payload.get("label", ""))
            self._stage_state[stage] = ("running", "进行中…")
            self._progress_state = (0, f"{label}…")
            if page is not None:
                page.on_stage_start(stage, label)  # type: ignore[attr-defined]
            self._set_status(f"运行中：{label}")

        elif event.type is EventType.STAGE_END:
            stage = str(payload.get("stage", ""))
            ok = bool(payload.get("ok", False))
            detail = str(payload.get("detail", ""))
            status = str(payload.get("status") or ("ok" if ok else "fail"))
            self._stage_state[stage] = (status, detail)
            if page is not None:
                page.on_stage_end(stage, ok, detail, status)  # type: ignore[attr-defined]

        elif event.type is EventType.PROGRESS:
            percent = int(payload.get("percent", 0))
            stage = str(payload.get("stage", ""))
            detail = str(payload.get("detail", ""))
            _, label = self._progress_state
            self._progress_state = (percent, label)
            if page is not None:
                page.on_progress(percent, stage, detail)  # type: ignore[attr-defined]

        elif event.type is EventType.ERROR:
            self._record(f"错误：{payload.get('message', '')}", "error")

        elif event.type is EventType.DONE:
            ok = bool(payload.get("ok", False))
            summary = payload.get("summary") or {}
            if isinstance(summary, dict):
                text = str(summary.get("summary") or summary.get("error") or "")
            else:
                text = str(summary)
            self._progress_state = (100 if ok else self._progress_state[0], text or "完成")
            if page is not None:
                page.on_done(ok, text)  # type: ignore[attr-defined]
            self._set_status(("完成" if ok else f"失败：{text}")[:40])

    def _set_status(self, text: str) -> None:
        self._status_text = text
        try:
            self.status_label.configure(
                text=text,
                text_color=self.palette.text_muted if "运行" in text else self.palette.text_dim,
            )
        except tk.TclError:
            pass

    # ---------------------------------------------------------------- 任务

    def start_job(
        self,
        *,
        sources: list[str],
        source_kind: str = "local",
        share_password: str = "",
        overrides: dict[str, dict[str, str]] | None = None,
    ) -> bool:
        """启动流水线。已有任务在跑时返回 False，调用方据此恢复按钮。

        overrides：按来源原文索引的手填资料（coser / 作品 / 角色 / 头像背景等），
        由流水线在生成草稿与发布时使用。
        """
        if self._worker is not None and self._worker.is_alive():
            self.log("已有任务在运行，请等待或先取消", "warn")
            return False

        source_meta: dict[str, SourceMeta] = {}
        for source, fields in (overrides or {}).items():
            if not any(str(value).strip() for value in fields.values()):
                continue
            source_meta[source] = SourceMeta(
                coser=str(fields.get("coser", "")),
                coser_avatar=str(fields.get("coser_avatar", "")),
                coser_background=str(fields.get("coser_background", "")),
                coser_description=str(fields.get("coser_description", "")),
                work=str(fields.get("work", "")),
                character=str(fields.get("character", "")),
                character_description=str(fields.get("character_description", "")),
                character_background=str(fields.get("character_background", "")),
                character_avatar=str(fields.get("character_avatar", "")),
            )

        spec = JobSpec(
            sources=list(sources),
            share_password=share_password,
            archive_password=self.settings.archive_password,
            overrides=source_meta,
        )
        pipeline = Pipeline(
            self.settings,
            self.bus,
            rename_before_flatten=self.settings.rename_before_flatten,
            request_link=self.request_gallery_link,
            interactive=True,
        )
        self._cancel_token = pipeline.cancel

        self._stage_state.clear()
        self._progress_state = (0, "启动中…")

        self._worker = threading.Thread(
            target=self._run_worker,
            args=(pipeline, spec, source_kind),
            name="pipeline-worker",
            daemon=True,
        )
        self._worker.start()
        self._set_status("运行中…")
        return True

    def _run_worker(self, pipeline: Pipeline, spec: JobSpec, source_kind: str) -> None:
        try:
            pipeline.run(spec, source_kind=source_kind)
        except Exception as exc:  # noqa: BLE001 - 兜底，避免线程静默死亡
            self.bus.emit(Event.error(f"流水线线程异常: {exc}"))
            self.bus.emit(Event.done(False, {"error": str(exc)}))
        finally:
            self._queue.put(("finished", None))

    def _on_worker_finished(self) -> None:
        self._worker = None
        self._cancel_token = None

    def cancel_job(self) -> None:
        if self._cancel_token is not None:
            self._cancel_token.cancel()
            self._set_status("正在取消…")
        else:
            self.log("当前没有正在运行的任务", "info")

    # ---------------------------------------------------------------- 关闭

    def close(self) -> None:  # noqa: D102 - 覆盖基类
        try:
            self.cancel_job()
            self.save_settings()
        except Exception:  # noqa: BLE001 - 退出路径上不抛
            pass
        super().close()


def main() -> None:
    """GUI 入口。"""
    app = AppController()
    app.mainloop()


__all__ = ["AppController", "LogRecord", "main"]
