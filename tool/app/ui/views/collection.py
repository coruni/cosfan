"""采集页：数据表格 + 行属性检查器 + 阶段进度 + 运行日志。

页面本身不存任何状态：`app`（CollectionApp）持有全部数据，这里只把
状态翻译成控件。所以切页、切主题、重建 view() 都不会丢东西。
"""

from __future__ import annotations

from functools import partial
from typing import Any

import pyzed as pz
from pyzed import ui

from ..model import (
    NAME_FIELDS,
    PROFILE_FIELDS,
    SOURCE_KINDS,
    STAGES,
    SourceRow,
)
from . import common

#: 表格列定义（key 可以是字段名，也可以是取值的函数）
#:
#: 列序按「先看是什么，再看谁做的，最后看进度结果」排：
#: 标题 → coser / 作品 / 角色 → 来源 → 进度 → 状态 → 说明。
#: 类型不再单列一格（占地方且信息少），来源列已经能看出本地还是图站。
COLUMNS: list[Any] = [
    # 序号用「第几行」而不是内部 id：图站展开会替换掉原行，id 会跳号
    ui.Column("#", lambda row: row.seq, width=34, align="end", sortable=False),
    ui.Column("标题", lambda row: row.heading(20), width="fill:3"),
    ui.Column("coser", "coser", width=100),
    ui.Column("作品", "work", width=112),
    ui.Column("角色", "character", width=96),
    ui.Column("来源", lambda row: row.short_origin(20), width="fill:2"),
    ui.Column(
        "进度",
        lambda row: row.progress_percent(),
        width=92,
        align="end",
        render=lambda v: _progress_cell(v),
        sortable=False,
    ),
    ui.Column("状态", lambda row: row.status, width=76, render=lambda v: common.status_badge(v)),
    ui.Column(
        "说明",
        lambda row: _clip(row.detail, 18),
        width="fill:2",
        render=lambda v: ui.label(v or "", size="sm", color="text_muted", wrap=False),
    ),
]


def _clip(text: str, limit: int) -> str:
    """表格单元格不会自己加省略号，窄列先按字数截断。"""
    value = str(text or "")
    return value if len(value) <= limit else value[: limit - 1] + "…"


def _progress_cell(percent: int) -> Any:
    value = max(0, min(100, int(percent or 0)))
    if value <= 0:
        return ui.label("—", size="sm", color="text_placeholder")
    return pz.flex(
        [
            pz.container(ui.progress(value / 100, height=6), width="fill"),
            ui.label(f"{value}%", size="sm", mono=True, color="text_muted"),
        ],
        align="center",
        gap=6,
        width="fill",
    )


# ---------------------------------------------------------------------------
# 页面
# ---------------------------------------------------------------------------


def build(app: Any) -> Any:
    """采集页整体布局。"""
    return pz.column(
        [
            _command_bar(app),
            _source_bar(app),
            _main_area(app),
            _stage_pane(app),
            _log_pane(app),
        ],
        spacing=8,
        padding=(12, 12, 12, 10),
        height="fill",
    )


def _main_area(app: Any) -> Any:
    table = _table_pane(app)
    if not app.show_inspector:
        return table
    return pz.split(
        table,
        _inspector(app),
        ratio=0.72,
        min_size=460,
        min_size_second=300,
        height="fill",
    )


def _command_bar(app: Any) -> Any:
    rows: list[SourceRow] = app.rows
    done = sum(1 for row in rows if row.status == "完成")
    failed = sum(1 for row in rows if row.status in ("失败", "未产出"))
    active = sum(1 for row in rows if row.status in ("采集中", "处理中"))

    start = [
        ui.heading("采集", level=3),
        # 图站展开后一行就是一套作品，「条」比「行」贴切
        ui.badge(f"{len(rows) - active - done - failed} 待处理", tint="hint"),
    ]
    if active:
        start.append(ui.badge(f"进行中 {active}", tint="info", icon="loader"))
    if done:
        start.append(ui.badge(f"完成 {done}", tint="success", icon="circle-check"))
    if failed:
        start.append(ui.badge(f"失败 {failed}", tint="error", icon="circle-x"))

    end = [
        ui.button(
            "批量导入",
            icon="clipboard-paste",
            variant="ghost",
            size="sm",
            on_press=app.open_bulk,
        ),
        ui.button(
            "清空",
            icon="trash-2",
            variant="ghost",
            size="sm",
            disabled=app.running or not rows,
            on_press=app.clear_rows,
        ),
        ui.button(
            "开始处理",
            icon="play",
            variant="solid",
            size="sm",
            # 图站不需要预先加行：留空点下去就是「采最新」
            disabled=app.running or (not rows and app.kind != "galleryepic"),
            on_press=app.start_job,
        ),
        ui.button(
            "取消",
            icon="square",
            variant="ghost",
            size="sm",
            disabled=not app.running,
            on_press=app.cancel_job,
        ),
        ui.icon_button(
            "panel-right",
            app.toggle_inspector,
            size="sm",
            selected=app.show_inspector,
            tooltip="显示 / 收起属性面板",
        ),
    ]
    return pz.flex(
        [
            pz.flex(start, align="center", gap=8),
            pz.flex(end, align="center", gap=6),
        ],
        justify="between",
        align="center",
    )


def _source_bar(app: Any) -> Any:
    t = app.resolved_theme()
    kind_options = [label for _key, label in SOURCE_KINDS]
    current = dict(SOURCE_KINDS).get(app.kind, kind_options[0])

    add_input = ui.input(
        app.add_text,
        app.set_add_text,
        placeholder=app.add_placeholder,
        on_submit=app.add_source,
        icon="link",
        size="sm",
        id="add-source",
    )
    body = pz.flex(
        [
            ui.select(
                kind_options,
                current,
                lambda picked: app.set_kind(str(picked)),
                width=178,
                size="sm",
            ),
            pz.flex_item(add_input, grow=1),
            ui.button("添加", icon="plus", size="sm", on_press=app.add_source),
            *(
                [
                    ui.label(
                        "空队列点「开始处理」= 从图站最新一页开始",
                        size="sm",
                        color="text_placeholder",
                    )
                ]
                if app.kind == "galleryepic" and not app.rows
                else []
            ),
            ui.divider(vertical=True),
            ui.input(
                app.share_password,
                app.set_share_password,
                placeholder="提取码（可选）",
                width=120,
                size="sm",
                secure=False,
            ),
        ],
        align="center",
        gap=8,
        height=38,
    )
    paths = pz.flex(
        [
            ui.path_input(
                app.form.get("work_dir", ""),
                partial(app.set_form, "work_dir"),
                folder=True,
                size="sm",
                placeholder="工作目录",
            ),
            ui.path_input(
                app.form.get("output_dir", ""),
                partial(app.set_form, "output_dir"),
                folder=True,
                size="sm",
                placeholder="成品目录",
            ),
            ui.input(
                app.form.get("archive_password", ""),
                partial(app.set_form, "archive_password"),
                placeholder="打包密码（留空不加密）",
                width=168,
                size="sm",
                secure=True,
                id="archive-password",
            ),
        ],
        align="center",
        gap=8,
        height=32,
    )

    return pz.container(
        pz.column([body, paths], spacing=6),
        padding=8,
        bg=t.surface,
        border_color=t.border,
        border_width=1.0,
        radius=t.radius,
        width="fill",
    )


def _table_pane(app: Any) -> Any:
    count = len(app.rows)
    selected = app.selected
    listing = app.running and not count
    head = pz.flex(
        [
            ui.label(
                (
                    "正在读取图站列表…"
                    if listing
                    else f"采集队列{' · 已选 1 行' if selected else ''}"
                ),
                size="sm",
                color="text_muted",
            ),
            pz.space(width="fill"),
            ui.input(
                app.site_query,
                app.set_site_query,
                placeholder="站点关键词",
                width=170,
                size="sm",
                icon="search",
                on_submit=app.lookup_site,
            ),
            ui.button(
                "从站点查询",
                icon="download",
                variant="ghost",
                size="sm",
                loading=app.site_busy,
                on_press=app.lookup_site,
            ),
            ui.label(app.site_status, size="sm", color="text_muted"),
        ],
        align="center",
        gap=8,
    )

    table = ui.table(
        COLUMNS,
        app.rows,
        striped=True,
        row_height=34,
        height="fill",
        sort_by=app.sort_by,
        descending=app.sort_desc,
        on_sort=app.sort_rows,
        on_row_press=app.select_row,
        selected=selected,
        empty=ui.empty_state(
            "正在读取图站列表" if listing else "还没有来源",
            (
                "取到列表后会自动按作品列成行，一行一套"
                if listing
                else (
                    "图站不用填 ID：直接点「开始处理」就从最新一页开始采"
                    if app.kind == "galleryepic"
                    else "把路径 / 链接粘到上面的输入框，或直接把文件拖进窗口"
                )
            ),
            icon="globe" if listing else "inbox",
            height="shrink",
        ),
    )

    return pz.column([head, table], spacing=8, height="fill", width="fill")


def _inspector(app: Any) -> Any:
    row: SourceRow | None = app.selected
    if row is None:
        body: Any = pz.center(
            ui.empty_state(
                "未选中行",
                "在左侧表格点一行，在这里编辑 Coser / 作品 / 角色与站点资料",
                icon="panel-right",
                height="shrink",
            ),
            height="fill",
        )
    else:
        body = pz.scrollable(
            pz.column(
                [
                    _inspector_head(app, row),
                    ui.divider(),
                    common.form_row(
                        "来源",
                        # 图站展开的行里 origin 是内部行 key（auto::11123），
                        # 直接把作品名当输入框的值显示，别把内部标识露给用户
                        ui.input(
                            row.display or row.origin,
                            partial(app.update_row, row.id, "display" if row.display else "origin"),
                            mono=not row.display,
                            size="sm",
                            id=f"origin-{row.id}",
                        ),
                        vertical=True,
                    ),
                    common.form_row(
                        "类型",
                        common.choice(
                            SOURCE_KINDS,
                            row.kind,
                            partial(app.update_row, row.id, "kind"),
                        ),
                        vertical=True,
                    ),
                    ui.divider(),
                    ui.label("名称", size="sm", color="text_muted"),
                    *[_name_field(app, row, key, label) for key, label in NAME_FIELDS],
                    _profile_block(app, row),
                    ui.divider(),
                    pz.flex(
                        [
                            ui.button(
                                "补全 Coser",
                                icon="wand-2",
                                variant="ghost",
                                size="sm",
                                loading=app.busy_target(row.id, "coser"),
                                on_press=partial(app.enrich, row.id, "coser"),
                            ),
                            ui.button(
                                "补全角色",
                                icon="wand-2",
                                variant="ghost",
                                size="sm",
                                loading=app.busy_target(row.id, "character"),
                                on_press=partial(app.enrich, row.id, "character"),
                            ),
                        ],
                        gap=6,
                    ),
                ],
                spacing=10,
                padding=(2, 2, 2, 8),
            ),
            height="fill",
        )

    return pz.container(ui.card(body, title="行属性"), width=340)


def _inspector_head(app: Any, row: SourceRow) -> Any:
    return pz.flex(
        [
            common.status_badge(row.status),
            ui.label(f"#{row.id}", size="sm", mono=True, color="text_muted"),
            ui.label(row.title(), size="sm", color="text_muted"),
            pz.space(width="fill"),
            ui.icon_button(
                "trash-2",
                partial(app.remove_row, row.id),
                size="sm",
                tooltip="删除这一行",
            ),
        ],
        align="center",
        gap=6,
    )


def _name_field(app: Any, row: SourceRow, key: str, label: str) -> Any:
    """名称输入 + 站点候选下拉（没有候选时下拉置灰，保持控件树稳定）。"""
    options = app.suggestions_for(key)
    widgets: list[Any] = [
        ui.input(
            getattr(row, key),
            partial(app.update_row, row.id, key),
            placeholder="留空按资源名解析",
            size="sm",
            id=f"{key}-{row.id}",
        )
    ]
    if options:
        widgets.append(
            ui.select(
                options,
                None,
                partial(app.apply_suggestion, row.id, key),
                placeholder="从站点带入资料",
                size="sm",
            )
        )
    return common.form_row(label, pz.column(widgets, spacing=4), vertical=True)


def _profile_block(app: Any, row: SourceRow) -> Any:
    content = pz.column(
        [
            common.form_row(
                label,
                ui.input(
                    getattr(row, key),
                    partial(app.update_row, row.id, key),
                    placeholder="可选",
                    size="sm",
                    id=f"{key}-{row.id}",
                ),
            )
            for key, label in PROFILE_FIELDS
        ],
        spacing=8,
    )
    return ui.disclosure(
        "站点资料",
        content,
        open=app.profile_open,
        on_toggle=app.toggle_profile,
        end=ui.badge(f"{sum(1 for k, _ in PROFILE_FIELDS if getattr(row, k))}/6", tint="hint", size="sm"),
    )


def _stage_pane(app: Any) -> Any:
    stages = app.stages
    chips = []
    for index, (key, label) in enumerate(STAGES, start=1):
        state = stages.get(key)
        status = state.status if state else "idle"
        chips.append(
            ui.badge(
                f"{index:02d} {label}",
                tint=_stage_tint(status),
                icon=_stage_icon(status),
                size="sm",
            )
        )

    head = pz.flex(
        [
            ui.label("处理流程", size="sm", color="text_muted"),
            pz.container(ui.progress(app.progress, height=5), width="fill"),
            ui.label(app.progress_label, size="sm", color="text_muted"),
        ],
        align="center",
        gap=10,
    )
    return pz.column(
        [head, pz.row(chips, wrap=True, spacing=6)],
        spacing=6,
        width="fill",
    )


def _stage_tint(status: str) -> str:
    return {
        "running": "accent",
        "ok": "success",
        "fail": "error",
        "skip": "hint",
    }.get(status, "hint")


def _stage_icon(status: str) -> str:
    return {
        "running": "loader",
        "ok": "check",
        "fail": "x",
        "skip": "minus",
    }.get(status, "circle-dashed")


def _log_pane(app: Any) -> Any:
    t = app.resolved_theme()
    console = ui.console(
        app.log_entries,
        query=app.log_query,
        on_query=app.set_log_query,
        hidden=app.hidden_levels,
        on_toggle_level=app.toggle_level,
        on_clear=app.clear_logs,
        on_copy=app.copy_logs,
        sources=app.log_sources(),
        source=app.log_source,
        on_source=app.set_log_source,
        show_source=bool(app.log_sources()),
        placeholder="日志里过滤…",
        empty="还没有日志",
        font_size=12.0,
    )
    return pz.container(
        console,
        height=208,
        width="fill",
        bg=t.terminal,
        border_color=t.border,
        border_width=1.0,
        radius=t.radius,
        clip=True,
    )


# ---------------------------------------------------------------------------
# 弹窗
# ---------------------------------------------------------------------------


def bulk_modal(app: Any) -> Any:
    """批量导入：多行输入（用代码编辑器当文本域，支持粘贴一大段）。"""
    editor = ui.editor(
        "bulk-import",
        app.bulk_text,
        language="plain",
        gutter=False,
        active_line=False,
        wrap=True,
        height="fill",
        placeholder="一行一个：本地路径 / 网盘分享链接 / 图站链接或 ID",
    )
    body = pz.column(
        [
            ui.label(
                f"按当前类型「{KIND_LABEL.get(app.kind, app.kind)}」导入，重复的行会自动跳过。",
                size="sm",
                color="text_muted",
            ),
            pz.container(editor, height=240),
        ],
        spacing=8,
        width="fill",
    )
    return ui.modal(
        body,
        title="批量导入来源",
        width=620,
        on_close=app.close_bulk,
        footer=[
            ui.button("取消", variant="ghost", size="sm", on_press=app.close_bulk),
            ui.button(
                "导入",
                icon="check",
                variant="solid",
                size="sm",
                on_press=app.import_bulk,
            ),
        ],
    )


def link_modal(app: Any) -> Any:
    """图站下载页 → 用户粘贴网盘链接（流水线在工作线程里等这个结果）。"""
    request = app.link_request or {}
    body = pz.column(
        [
            ui.label(
                f"作品 #{request.get('gallery_id', '?')} 需要网盘原图链接",
                size="sm",
                color="text_muted",
            ),
            ui.label(
                str(request.get("download_url", "")),
                size="sm",
                mono=True,
                color="text_muted",
            ),
            pz.flex(
                [
                    ui.button(
                        "打开下载页",
                        icon="external-link",
                        variant="ghost",
                        size="sm",
                        on_press=app.open_download_page,
                    ),
                    ui.button(
                        "读剪贴板",
                        icon="clipboard-paste",
                        variant="ghost",
                        size="sm",
                        on_press=app.paste_link,
                    ),
                ],
                gap=6,
            ),
            ui.input(
                app.link_text,
                app.set_link_text,
                placeholder="粘贴 TeraBox / PikPak 链接",
                on_submit=app.confirm_link,
                id="link-answer",
            ),
            ui.label(app.link_status, size="sm", color="text_muted"),
        ],
        spacing=10,
        width="fill",
    )
    return ui.modal(
        body,
        title="图站下载链接",
        icon="link",
        width=560,
        on_close=app.skip_link,
        footer=[
            ui.button("跳过这一项", variant="ghost", size="sm", on_press=app.skip_link),
            ui.button("确定", icon="check", variant="solid", size="sm", on_press=app.confirm_link),
        ],
    )


__all__ = ["COLUMNS", "build", "bulk_modal", "link_modal"]
