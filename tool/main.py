#!/usr/bin/env python3
"""文章处理工具入口。

    python main.py                 # 打开界面（默认）
    python main.py --check         # 只做环境自检，不开窗
    python main.py --cli -s PATH   # 命令行跑一条流水线（服务器 / 无桌面环境）

界面依赖 pyzed-ui（Rust/Iced 渲染，自带 GPU 绘制与虚拟表格）；命令行模式
完全不需要它，所以在纯 Linux 服务器上也能直接跑。
"""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

# 让 `python main.py` 与 `python -m main` 都能找到 app 包
ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _fix_console_encoding() -> None:
    """Windows 控制台默认 GBK，打中文可能抛 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except (AttributeError, ValueError):
            pass


def run_check() -> int:
    """外部依赖自检。"""
    from app.core.binaries import probe_toolchain
    from app.core.config import CONFIG_DIR, CONFIG_FILE, load_settings

    status = probe_toolchain()
    print(f"配置目录 : {CONFIG_DIR}")
    print(f"配置文件 : {CONFIG_FILE}{'' if CONFIG_FILE.exists() else '（尚未生成）'}")
    print(f"7z       : {status.sevenzip.path if status.sevenzip else '✗ 未找到'}")
    print(f"ffmpeg   : {status.ffmpeg.path if status.ffmpeg else '✗ 未找到（非必需）'}")
    print(f"ffprobe  : {status.ffprobe.path if status.ffprobe else '✗ 未找到（非必需）'}")

    settings = load_settings()
    print(f"工作目录 : {settings.work_dir}")
    print(f"成品目录 : {settings.output_dir}")
    print(f"启用存储 : {[s.kind for s in settings.storages if s.enabled] or '无'}")

    if not status.ready:
        print("\n✗ 缺少 7z，无法打包或解压。")
        print("  把 7-Zip 放到 tool/bin/7z/<windows|linux>/，或设置 SEVENZIP_PATH。")
        return 1
    print("\n✓ 环境就绪")
    return 0


def run_cli(args: argparse.Namespace) -> int:
    """命令行跑流水线，事件直接打到标准输出。"""
    from app.core.config import CONFIG_FILE, JobSpec, SourceMeta, load_settings, save_settings
    from app.core.events import Event, EventBus, EventType
    from app.core.logging_setup import setup_logging
    from app.pipeline.runner import Pipeline

    settings = load_settings()
    if args.work_dir:
        settings.work_dir = args.work_dir
    if args.output_dir:
        settings.output_dir = args.output_dir
    if args.pack_password is not None:
        settings.archive_password = args.pack_password
    if args.rename_before_flatten:
        settings.rename_before_flatten = True

    # Telegram 采集参数
    if args.telegram_api_id:
        settings.telegram_api_id = args.telegram_api_id
    if args.telegram_api_hash:
        settings.telegram_api_hash = args.telegram_api_hash
    if args.telegram_phone:
        settings.telegram_phone = args.telegram_phone
    if args.telegram_limit is not None:
        settings.telegram_channel_limit = max(1, min(args.telegram_limit, 500))
    if args.no_skip_downloaded:
        settings.telegram_skip_downloaded = False

    # TeraBox 采集参数
    if getattr(args, "terabox_cookie", None):
        settings.terabox_cookie = args.terabox_cookie.strip()

    # 代理参数
    if args.proxy:
        from app.core.proxy import ProxyError, parse_proxy_url

        try:
            spec = parse_proxy_url(args.proxy)
        except ProxyError as exc:
            print(f"代理地址无法识别: {exc}", file=sys.stderr)
            return 1
        settings.proxy_type = spec.kind
        settings.proxy_host = spec.host
        settings.proxy_port = spec.port
        settings.proxy_username = spec.username
        settings.proxy_password = spec.password
        settings.proxy_secret = spec.secret
    if args.proxy_scope:
        settings.proxy_scope = args.proxy_scope

    bus = EventBus()
    setup_logging(bus, level=logging.DEBUG if args.verbose else logging.INFO)

    prefix = {"debug": "·", "info": " ", "success": "✓", "warn": "!", "error": "✗"}
    stage_names = {
        "collect": "采集",
        "download": "下载",
        "extract": "解压",
        "clean": "清广告",
        "flatten": "展平",
        "rename": "重命名",
        "exif": "EXIF",
        "pack": "打包",
    }

    def on_event(event: Event) -> None:
        payload = event.payload or {}
        if event.type is EventType.LOG:
            mark = prefix.get(event.level.value, " ")
            print(f"[{mark}] {payload.get('message', '')}", flush=True)
        elif event.type is EventType.STAGE_START:
            index = payload.get("index", 0)
            total = payload.get("total", 0)
            print(f"\n── [{index}/{total}] {payload.get('label', '')} ──", flush=True)
        elif event.type is EventType.STAGE_END:
            mark = "✓" if payload.get("ok") else "✗"
            name = stage_names.get(str(payload.get("stage", "")), payload.get("stage", ""))
            print(f"   {mark} {name}: {payload.get('detail', '')}", flush=True)
        elif event.type is EventType.PROGRESS:
            if args.verbose:
                print(f"   {payload.get('percent', 0)}%", flush=True)

    bus.subscribe(on_event)

    overrides = {}
    if any(
        [
            args.coser,
            args.work,
            args.character,
            args.coser_avatar,
            args.coser_background,
            args.coser_description,
            args.character_description,
            args.character_avatar,
            args.character_background,
        ]
    ):
        meta = SourceMeta(
            coser=args.coser or "",
            coser_avatar=args.coser_avatar or "",
            coser_background=args.coser_background or "",
            coser_description=args.coser_description or "",
            work=args.work or "",
            character=args.character or "",
            character_description=args.character_description or "",
            character_avatar=args.character_avatar or "",
            character_background=args.character_background or "",
        )
        overrides = {source: meta for source in args.source}

    spec = JobSpec(
        sources=list(args.source),
        share_password=args.share_password or "",
        archive_password=settings.archive_password,
        overrides=overrides,
    )

    def request_code() -> str:
        """Telegram 登录验证码：从终端读。"""
        try:
            return input("Telegram 验证码: ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return ""

    def request_password() -> str:
        """两步验证密码：从终端读。"""
        try:
            return input("两步验证密码: ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return ""

    pipeline = Pipeline(
        settings,
        bus,
        rename_before_flatten=settings.rename_before_flatten,
        request_code=request_code,
        request_password=request_password,
    )
    result = pipeline.run(spec, source_kind=args.kind)

    print()
    for archive in result.archives:
        print(f"产出: {archive}")
    for uploaded in result.uploads:
        print(f"已上传: {uploaded}")
    print(f"结果: {result.summary()}")

    if result.ok and args.save:
        save_settings(settings)
        print(f"配置已保存到 {CONFIG_FILE}")
    return 0 if result.ok else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cosfan-tool",
        description="文章/资源处理工具：采集 → 下载 → 解压 → 清广告 → 展平 → 重命名 → 打包(.7z.lz4) → 上传",
    )
    parser.add_argument("--check", action="store_true", help="只做环境自检后退出")
    parser.add_argument("--cli", action="store_true", help="命令行模式，不开界面")
    parser.add_argument(
        "-s", "--source", action="append", default=[], help="输入源，可重复（目录 / 压缩包 / 分享链接）"
    )
    parser.add_argument(
        "-k",
        "--kind",
        choices=["local", "baidu_share", "terabox", "telegram"],
        default="local",
        help="输入源类型：local / baidu_share / terabox / telegram（默认 local）",
    )
    parser.add_argument("-p", "--share-password", help="网盘分享提取码")
    parser.add_argument("--pack-password", help="覆盖打包密码")
    parser.add_argument("--work-dir", help="覆盖工作目录")
    parser.add_argument("--output-dir", help="覆盖成品目录")
    parser.add_argument("--rename-before-flatten", action="store_true", help="先重命名再展平")
    parser.add_argument("--coser", help="所有来源统一覆盖 Coser 名")
    parser.add_argument("--work", help="所有来源统一覆盖作品名")
    parser.add_argument("--character", help="所有来源统一覆盖角色名")
    parser.add_argument("--coser-avatar", help="Coser 头像 URL")
    parser.add_argument("--coser-background", help="Coser 背景 URL")
    parser.add_argument("--coser-description", help="Coser 简介")
    parser.add_argument("--character-description", help="角色简介")
    parser.add_argument("--character-avatar", help="角色头像 URL")
    parser.add_argument("--character-background", help="角色背景 URL")
    parser.add_argument("--telegram-api-id", help="Telegram api_id（https://my.telegram.org/apps）")
    parser.add_argument("--telegram-api-hash", help="Telegram api_hash")
    parser.add_argument("--telegram-phone", help="Telegram 手机号（带区号，如 +8613800138000）")
    parser.add_argument("--telegram-limit", type=int, help="频道一次最多翻几条消息（1-500，默认 50）")
    parser.add_argument("--terabox-cookie", help="TeraBox 的 ndus Cookie（匿名访问受限时填写）")
    parser.add_argument("--no-skip-downloaded", action="store_true", help="忽略已下载清单，强制重新下载")
    parser.add_argument(
        "--proxy",
        help="代理地址，如 socks5://127.0.0.1:7890 或 socks5://user:pass@host:port；"
        "MTProxy 写成 mtproxy://host:port#secret",
    )
    parser.add_argument(
        "--proxy-scope",
        choices=["telegram", "all"],
        help="代理生效范围：telegram（默认，仅 Telegram）/ all（连网盘与站点也走）",
    )
    parser.add_argument("--save", action="store_true", help="成功后把本次参数写回配置文件")
    parser.add_argument("--verbose", action="store_true", help="输出更详细的进度")
    return parser


def main(argv: list[str] | None = None) -> int:
    _fix_console_encoding()
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.check:
        return run_check()

    if args.cli or args.source:
        # 本地文件与 Telegram 都必须给出来源
        if not args.source:
            parser.error("命令行模式需要至少一个 -s/--source")
        return run_cli(args)

    try:
        from app.ui.app import main as gui_main
    except ImportError as exc:  # 没装 pyzed-ui
        print(f"界面依赖缺失: {exc}", file=sys.stderr)
        print("请安装依赖：pip install -r requirements.txt", file=sys.stderr)
        print("或在无图形环境时使用：python main.py --cli -s <路径>", file=sys.stderr)
        return 2

    gui_main()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
