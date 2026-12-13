"""Canvas 自绘表格。

为什么不用控件拼：一行三列就是三个 Label，日志上千行时立刻卡死
（CustomTkinter 每个控件都要建画布、算 DPI），而且滚动时 Tk 要为
每个控件重算布局。这里改为「一个 Canvas 画文字」，只画视口内的行，
几千行与几十行的开销一样。

功能取舍：
    - 表头独立 Canvas，始终固定在顶部
    - 行支持斑马纹、单行底色覆盖（用于「进行中」）、逐格文字色
    - 单选 / Ctrl 多选 / Shift 连选 / 双击激活
    - 不做横向滚动：最后一列标记 stretch 吃掉剩余宽度，
      窗口再窄也只压缩这一列，不去挤其它列
"""

from __future__ import annotations

import tkinter as tk
from collections.abc import Callable
from dataclasses import dataclass

import customtkinter as ctk

from .theme import Palette, ui_font

#: 单元格左右内边距
PAD_X = 9
#: 右侧自绘滚动条的占位宽度
BAR_WIDTH = 12
MIN_STRETCH_WIDTH = 60


@dataclass
class Column:
    """一列的定义。"""

    title: str
    width: int
    align: str = "w"  # w / e / center
    stretch: bool = False


@dataclass
class Row:
    """一行数据。"""

    key: str
    cells: list[str]
    #: 逐格文字色，None 表示用默认色
    colors: list[str | None] | None = None
    #: 整行底色覆盖（不走斑马纹）
    bg: str | None = None


class DataTable(ctk.CTkFrame):
    """轻量表格。数据整体替换或按 key 更新单行。"""

    def __init__(
        self,
        master: tk.Misc,
        palette: Palette,
        columns: list[Column],
        *,
        row_height: int = 26,
        header_height: int = 28,
        multi_select: bool = True,
        on_select: Callable[[list[str]], None] | None = None,
        on_activate: Callable[[str], None] | None = None,
        empty_text: str = "暂无数据",
    ) -> None:
        super().__init__(master, fg_color=palette.surface, corner_radius=0)
        self.palette = palette
        self._columns = columns
        self._row_height = row_height
        self._header_height = header_height
        self._multi = multi_select
        self._on_select = on_select
        self._on_activate = on_activate
        self._empty_text = empty_text

        self._rows: list[Row] = []
        self._index: dict[str, int] = {}
        self._selected: set[str] = set()
        self._anchor: str | None = None
        self._hover: int = -1
        self._hover_after: str | None = None
        #: 重绘重入守卫
        self._drawing = False

        self._font = ui_font(12)
        self._font_bold = ui_font(11, "bold")
        self._mono = ui_font(11)

        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(1, weight=1)

        self._header = tk.Canvas(
            self,
            height=header_height,
            bg=palette.surface_alt,
            highlightthickness=0,
            bd=0,
        )
        self._header.grid(row=0, column=0, sticky="ew", padx=(0, BAR_WIDTH))

        self._canvas = tk.Canvas(
            self,
            bg=palette.surface,
            highlightthickness=0,
            bd=0,
        )
        self._canvas.grid(row=1, column=0, sticky="nsew", padx=(0, BAR_WIDTH))

        # 自己画滚动条：CTkScrollbar.set() 内部会 update_idletasks()，
        # 等于在事件派发中途插队，和我们排的空闲回调互相触发会直接卡死。
        # 原生 tk.Scrollbar 又和整体风格不搭，索性画一条细的。
        self._bar = tk.Canvas(
            self,
            width=BAR_WIDTH - 2,
            bg=palette.surface,
            highlightthickness=0,
            bd=0,
            cursor="arrow",
        )
        self._bar.grid(row=1, column=1, sticky="ns")
        self._bar.bind("<Button-1>", self._bar_press)
        self._bar.bind("<B1-Motion>", self._bar_drag)
        self._bar_grab = 0.0

        self._canvas.configure(yscrollcommand=self._on_scroll)

        self._canvas.bind("<Configure>", self._on_resize)
        self._header.bind("<Configure>", self._on_resize)
        self._bar.bind("<Configure>", lambda _e: self._draw_bar())
        self._canvas.bind("<Button-1>", self._on_click)
        self._canvas.bind("<Double-Button-1>", self._on_double)
        self._canvas.bind("<Motion>", self._on_motion)
        self._canvas.bind("<Leave>", self._on_leave)
        self._canvas.bind("<MouseWheel>", self._on_wheel)          # Windows
        self._canvas.bind("<Button-4>", lambda e: self._wheel(-1))  # X11 上滚
        self._canvas.bind("<Button-5>", lambda e: self._wheel(1))   # X11 下滚

        self._redraw_header()

    # ---------------------------------------------------------------- 数据

    def set_rows(self, rows: list[Row]) -> None:
        self._rows = list(rows)
        self._reindex()
        # 保持选中集合与现存行一致，避免删行后残留 ghost key
        self._selected &= set(self._index)
        self._sync_scrollregion()
        self._redraw()

    def append_row(self, row: Row) -> None:
        at_bottom = self._at_bottom()
        self._rows.append(row)
        self._index[row.key] = len(self._rows) - 1
        self._sync_scrollregion()
        if at_bottom:
            self._canvas.yview_moveto(1.0)
        self._redraw()

    def append_many(self, rows: list[Row]) -> None:
        if not rows:
            return
        at_bottom = self._at_bottom()
        for row in rows:
            self._rows.append(row)
        self._reindex()
        self._sync_scrollregion()
        if at_bottom:
            self._canvas.yview_moveto(1.0)
        self._redraw()

    def update_row(
        self,
        key: str,
        *,
        cells: list[str] | None = None,
        colors: list[str | None] | None = None,
        bg: str | None = None,
        keep_bg: bool = False,
    ) -> None:
        index = self._index.get(key)
        if index is None:
            return
        row = self._rows[index]
        if cells is not None:
            row.cells = list(cells)
        if colors is not None:
            row.colors = list(colors)
        if not keep_bg:
            row.bg = bg
        self._redraw()

    def remove_row(self, key: str) -> None:
        index = self._index.get(key)
        if index is None:
            return
        self._rows.pop(index)
        self._selected.discard(key)
        self._reindex()
        self._sync_scrollregion()
        self._redraw()

    def clear(self) -> None:
        self._rows.clear()
        self._index.clear()
        self._selected.clear()
        self._anchor = None
        self._sync_scrollregion()
        self._redraw()

    def row_count(self) -> int:
        return len(self._rows)

    def find_row(self, key: str) -> Row | None:
        index = self._index.get(key)
        return self._rows[index] if index is not None else None

    def _reindex(self) -> None:
        self._index = {row.key: index for index, row in enumerate(self._rows)}

    # ---------------------------------------------------------------- 选择

    def selected_keys(self) -> list[str]:
        """按表格顺序返回选中的 key。"""
        return [row.key for row in self._rows if row.key in self._selected]

    def select_keys(self, keys: list[str]) -> None:
        self._selected = {key for key in keys if key in self._index}
        if keys:
            self._anchor = keys[-1]
        self._redraw()
        self._emit_select()

    def select_all(self) -> None:
        self.select_keys([row.key for row in self._rows])

    def clear_selection(self) -> None:
        self._selected.clear()
        self._redraw()
        self._emit_select()

    def _emit_select(self) -> None:
        if self._on_select is not None:
            self._on_select(self.selected_keys())

    # ---------------------------------------------------------------- 滚动

    def _at_bottom(self) -> bool:
        first, last = self._canvas.yview()
        return last >= 0.999

    def _sync_scrollregion(self) -> None:
        width = self._canvas.winfo_width() or 1
        height = max(1, len(self._rows) * self._row_height)
        self._canvas.configure(scrollregion=(0, 0, width, height))
        self._draw_bar()

    def _on_scroll(self, first: str, last: str) -> None:
        self._redraw()
        self._draw_bar()

    # ---------------------------------------------------------------- 自绘滚动条

    def _draw_bar(self) -> None:
        bar = self._bar
        try:
            bar.delete("all")
            height = bar.winfo_height()
            width = bar.winfo_width()
            if height <= 2 or width <= 1:
                return
            first, last = self._canvas.yview()
            if last - first >= 0.999:
                return
            top = first * height
            bottom = last * height
            bar.create_rectangle(
                1, top, width - 1, max(bottom, top + 18), fill=self.palette.border, outline=""
            )
        except tk.TclError:
            pass

    def _bar_press(self, event: tk.Event) -> None:
        height = self._bar.winfo_height() or 1
        first, last = self._canvas.yview()
        top, bottom = first * height, last * height
        if top <= event.y <= bottom:
            self._bar_grab = event.y - top
        else:
            # 点轨道：滑块居中于指针，等于翻页
            self._bar_grab = (bottom - top) / 2
            self._bar_move(event.y)

    def _bar_drag(self, event: tk.Event) -> None:
        self._bar_move(event.y)

    def _bar_move(self, y: float) -> None:
        height = self._bar.winfo_height() or 1
        first, last = self._canvas.yview()
        span = last - first
        fraction = (y - self._bar_grab) / height
        self._canvas.yview_moveto(max(0.0, min(1.0 - span, fraction)))

    def _on_wheel(self, event: tk.Event) -> str:
        self._wheel(-1 if event.delta > 0 else 1)
        return "break"

    def _wheel(self, direction: int) -> str:
        self._canvas.yview_scroll(direction * 3, "units")
        return "break"

    # ---------------------------------------------------------------- 绘制

    def _column_widths(self) -> list[int]:
        total = self._canvas.winfo_width() or self._header.winfo_width() or 600
        fixed = sum(col.width for col in self._columns if not col.stretch)
        stretch_cols = [col for col in self._columns if col.stretch]
        widths: list[int] = []
        if not stretch_cols:
            extra = max(0, total - fixed)
            share = extra // max(1, len(self._columns))
            return [col.width + (share if index == len(self._columns) - 1 else 0)
                    for index, col in enumerate(self._columns)]

        stretch_width = max(MIN_STRETCH_WIDTH, total - fixed)
        for col in self._columns:
            widths.append(stretch_width if col.stretch else col.width)
        return widths

    def _redraw_header(self) -> None:
        canvas = self._header
        canvas.delete("all")
        width = canvas.winfo_width() or self._canvas.winfo_width() or 600
        height = self._header_height
        canvas.configure(bg=self.palette.surface_alt)

        canvas.create_line(0, height - 1, width, height - 1, fill=self.palette.border)

        x = 0
        for col, col_width in zip(self._columns, self._column_widths()):
            anchor, tx = self._anchor_for(col, x, col_width)
            canvas.create_text(
                tx,
                height / 2,
                text=col.title,
                anchor=anchor,
                fill=self.palette.text_muted,
                font=self._font_bold,
            )
            x += col_width
        # 右侧被滚动条占掉的空隙也补上分隔线，避免表头看起来被截断
        canvas.create_line(width - 1, 0, width - 1, height, fill=self.palette.border)

    def _anchor_for(self, col: Column, x: int, width: int) -> tuple[str, float]:
        if col.align == "e":
            return "e", x + width - PAD_X
        if col.align == "center":
            return "center", x + width / 2
        return "w", x + PAD_X

    def _redraw(self) -> None:
        # 重入保护：滚动条同步等操作会派发事件，重绘进行中再来一次就跳过
        if self._drawing:
            return
        self._drawing = True
        try:
            self._paint()
        except tk.TclError:
            # 控件已销毁（换主题 / 关窗口），忽略
            pass
        finally:
            self._drawing = False
        self._draw_bar()

    def _paint(self) -> None:
        canvas = self._canvas
        canvas.delete("all")
        canvas.configure(bg=self.palette.surface)

        width = canvas.winfo_width() or 1
        height = canvas.winfo_height() or 1

        if not self._rows:
            canvas.create_text(
                width / 2,
                height / 2,
                text=self._empty_text,
                fill=self.palette.text_dim,
                font=self._font,
            )
            return

        row_h = self._row_height
        top = max(0, int(canvas.canvasy(0) // row_h))
        visible = height // row_h + 2
        bottom = min(len(self._rows), top + visible)
        widths = self._column_widths()

        for index in range(top, bottom):
            row = self._rows[index]
            y = index * row_h
            bg = self._row_bg(index, row)
            if bg:
                canvas.create_rectangle(0, y, width, y + row_h, fill=bg, outline="")
            # 斑马纹用极细的分隔线代替大面积色块，密集表格更干净
            canvas.create_line(
                0, y + row_h - 1, width, y + row_h - 1, fill=self.palette.border
            )

            x = 0
            for column_index, (col, col_width) in enumerate(zip(self._columns, widths)):
                text = row.cells[column_index] if column_index < len(row.cells) else ""
                color = self._cell_color(row, column_index)
                anchor, tx = self._anchor_for(col, x, col_width)
                canvas.create_text(
                    tx,
                    y + row_h / 2,
                    text=self._fit(str(text), col_width - PAD_X * 2),
                    anchor=anchor,
                    fill=color,
                    font=self._mono if column_index == 0 else self._font,
                )
                x += col_width

        # 顶部与底部各留一条边界，滚到边缘时不会和表头糊在一起
        canvas.create_line(0, 0, width, 0, fill=self.palette.border)

    def _row_bg(self, index: int, row: Row) -> str:
        if row.key in self._selected:
            return self.palette.accent_dim
        if row.bg:
            return row.bg
        if index == self._hover:
            return self.palette.hover
        # 斑马纹：用 surface_alt 太抢眼，改用 hover 的 1/3 观感不存在，
        # 这里直接交替空白 / 极淡底色，靠分隔线区分
        return self.palette.surface if index % 2 == 0 else self.palette.surface_alt

    def _cell_color(self, row: Row, index: int) -> str:
        if row.colors and index < len(row.colors):
            color = row.colors[index]
            if color:
                return color
        return self.palette.text

    def _fit(self, text: str, width: int) -> str:
        """按像素宽度截断并补省略号。"""
        if width <= 8 or not text:
            return text
        try:
            if self._mono.measure(text) <= width:
                return text
        except tk.TclError:
            return text

        lo, hi = 0, len(text)
        while lo < hi:
            mid = (lo + hi) // 2
            if self._mono.measure(text[:mid] + "…") <= width:
                lo = mid + 1
            else:
                hi = mid
        return text[: max(0, lo - 1)] + "…"

    # ---------------------------------------------------------------- 事件

    def _on_resize(self, _event: tk.Event) -> None:
        self._sync_scrollregion()
        self._redraw_header()
        self._redraw()

    def _row_at(self, y: int) -> int:
        return int(self._canvas.canvasy(y) // self._row_height)

    def _on_click(self, event: tk.Event) -> None:
        self._canvas.focus_set()
        index = self._row_at(event.y)
        if not 0 <= index < len(self._rows):
            if not (event.state & 0x0004):
                self.clear_selection()
            return

        key = self._rows[index].key
        ctrl = bool(event.state & 0x0004)
        shift = bool(event.state & 0x0001)

        if shift and self._anchor and self._anchor in self._index:
            start = self._index[self._anchor]
            lo, hi = sorted((start, index))
            keys = [self._rows[i].key for i in range(lo, hi + 1)]
            self._selected = set(keys) if not ctrl else self._selected | set(keys)
        elif ctrl:
            if key in self._selected:
                self._selected.discard(key)
            else:
                self._selected.add(key)
            self._anchor = key
        else:
            self._selected = {key} if self._multi else {key}
            self._anchor = key

        self._redraw()
        self._emit_select()

    def _on_double(self, event: tk.Event) -> None:
        index = self._row_at(event.y)
        if 0 <= index < len(self._rows) and self._on_activate is not None:
            self._on_activate(self._rows[index].key)

    def _on_motion(self, event: tk.Event) -> None:
        index = self._row_at(event.y)
        if index >= len(self._rows):
            index = -1
        if index == self._hover:
            return
        self._hover = index
        # 鼠标扫过时每像素一次重绘太浪费，合并到下一帧
        if self._hover_after is None:
            self._hover_after = self.after(16, self._flush_hover)

    def _flush_hover(self) -> None:
        self._hover_after = None
        self._redraw()

    def _on_leave(self, _event: tk.Event) -> None:
        if self._hover != -1:
            self._hover = -1
            self._redraw()


__all__ = ["Column", "DataTable", "Row"]
