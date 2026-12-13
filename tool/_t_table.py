"""DataTable 冒烟测试：渲染、选择、滚动、主题。"""

from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import customtkinter as ctk
from PIL import ImageGrab

from app.ui.table import Column, DataTable, Row
from app.ui.theme import DARK, LIGHT

MODE = sys.argv[1] if len(sys.argv) > 1 else "dark"
palette = LIGHT if MODE == "light" else DARK

root = ctk.CTk(fg_color=palette.bg)
root.geometry("900x520+100+100")

table = DataTable(
    root,
    palette,
    [
        Column("#", 44, "e"),
        Column("来源", 320),
        Column("类型", 110),
        Column("状态", 90, "center"),
        Column("进度", 70, "e"),
        Column("耗时", 80, "e"),
        Column("结果", 260, stretch=True),
    ],
    on_select=lambda keys: print("选中:", keys),
)
table.pack(fill="both", expand=True, padx=16, pady=16)

rows = []
for i in range(1, 41):
    rows.append(
        Row(
            key=f"src-{i}",
            cells=[
                str(i),
                rf"E:\cosfan\tool\work\_v13_{i} 一个很长很长很长的目录名用于测试截断",
                "本地目录",
                "完成" if i % 3 else "失败",
                "100%" if i % 3 else "42%",
                "2m13s" if i % 3 else "0m08s",
                f"xxx_{i}.7z.lz4" if i % 3 else "解压失败：密码错误",
            ],
            colors=[None] * 6
            + [palette.success if i % 3 else palette.error],
        )
    )

table.set_rows(rows)
table.select_keys(["src-2", "src-5"])

root.update()
time.sleep(0.4)
root.update()

x, y = root.winfo_rootx(), root.winfo_rooty()
w, h = root.winfo_width(), root.winfo_height()
ImageGrab.grab(bbox=(x, y, x + w, y + h)).save(
    rf"E:\cosfan\tool\work\_table_{MODE}.png"
)
print("rows =", table.row_count(), "selected =", table.selected_keys())

# 滚动到底部，检查虚拟绘制与滚动条同步
table._canvas.yview_moveto(1.0)
root.update()
time.sleep(0.2)
root.update()
ImageGrab.grab(bbox=(x, y, x + w, y + h)).save(
    rf"E:\cosfan\tool\work\_table_{MODE}_bottom.png"
)
print("scrolled ok")

root.destroy()
