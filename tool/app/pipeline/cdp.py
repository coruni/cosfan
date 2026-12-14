"""用真实浏览器（CDP）通过 Cloudflare 人机验证，再把 cookie 交给 requests。

为什么不用纯 HTTP 硬扛：

    cf_clearance 只有在浏览器里跑完 CF 的 JS 挑战（必要时还要过 Turnstile）
    之后才会下发，而且和 UA 绑定。纯 requests 伪造指纹既不可靠也更容易
    触发风控，反复撞还会把 IP 打进黑名单。

这里的做法是「借一下真浏览器」：

    1. 若本机已有开着调试端口的 Chrome/Edge，直接复用，不重开窗口；
    2. 否则用独立 profile 启动一个可见窗口（用户能看到它在做什么）；
    3. 用 CDP 导航到目标页，轮询直到出现 cf_clearance；
    4. 把 cookie + 同一个 UA 交回去，requests 侧带着它们请求即可。

窗口可见是有意的：Turnstile 有时要人点一下「验证你是人类」。
程序会自动等，用户在窗口里点完，这边立刻拿到 cookie 继续跑。

仅用于访问你有权访问的公开页面；站点条款与频率限制仍需自行遵守。
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..core.process import CancelToken

#: 自带调试端口的常见安装位置（没在 PATH 里时兜底）
WINDOWS_BROWSERS: list[tuple[str, list[str]]] = [
    ("Chrome", [r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"]),
    ("Edge", [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"]),
    ("Chromium", [r"C:\Program Files\Chromium\Application\chrome.exe"]),
]

POSIX_BROWSERS: list[tuple[str, list[str]]] = [
    ("Chrome", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]),
    ("Chromium", ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]),
]

#: Cloudflare 挑战页的特征（标题与正文都会变，几类都认一下）
CHALLENGE_TITLES = (
    "just a moment",
    "attention required",
    "checking your browser",
    "请稍候",
    "正在进行安全验证",
    "验证您是否是真人",
)
CHALLENGE_BODY = (
    "checking your browser",
    "verify you are human",
    "cf-chl",
    "challenge-platform",
    "enable javascript and cookies",
)

#: 挑战页常见的状态码（不是全部，有些是 200 + 挑战 HTML）
CHALLENGE_STATUS = {403, 429, 503}

#: 页面正常、但没看到任何 Cloudflare cookie 时，再宽限几秒才判定「站点没开验证」。
#: cf_clearance 是挑战脚本跑完才种下的，刚 onload 时常常还看不到。
NOTICE_GRACE = 8.0

#: 浏览器自己报的错（证书、断网、重定向打转）：这时等再久也没用
BROWSER_FAILURE_TITLES = (
    "privacy error",
    "your connection is not private",
    "this site can't be reached",
    "this site can’t be reached",
    "隐私设置错误",
    "您的连接不是私密连接",
    "无法访问此网站",
    "重定向次数过多",
)

#: 首屏就抹掉自动化痕迹，省得 CF 一进门就判定脚本
STEALTH_JS = """
Object.defineProperty(navigator, 'webdriver', {get: () => undefined});
Object.defineProperty(navigator, 'languages', {get: () => ['zh-CN', 'zh', 'en']});
Object.defineProperty(navigator, 'plugins', {get: () => [1, 2, 3, 4, 5]});
"""


class CdpError(RuntimeError):
    """浏览器或 CDP 交互失败。"""


@dataclass
class Clearance:
    """一次通过验证的结果：cookie 与配套 UA。"""

    url: str
    user_agent: str = ""
    cookies: dict[str, str] = field(default_factory=dict)
    #: 是否真的看到了 cf_clearance（没有也可能是站点本来就没开验证）
    challenge_seen: bool = False
    waited: float = 0.0

    @property
    def ok(self) -> bool:
        return bool(self.cookies)

    def cookie_header(self) -> str:
        return "; ".join(f"{name}={value}" for name, value in self.cookies.items())


# --------------------------------------------------------------------------- 浏览器


def find_browser(prefer: str = "auto") -> tuple[str, Path] | None:
    """找可用的 Chromium 系浏览器，返回 (名字, 路径)。"""
    table = WINDOWS_BROWSERS if os.name == "nt" else POSIX_BROWSERS
    order = {name: index for index, (name, _) in enumerate(table)}
    if prefer and prefer != "auto":
        wanted = prefer.strip().lower()
        table = sorted(
            table,
            key=lambda item: 0 if item[0].lower() == wanted else 1,
        )
    else:
        # auto：Chrome 优先，其次 Edge —— Edge 在 Windows 上基本必装
        table = sorted(table, key=lambda item: order.get(item[0], 99))

    for name, candidates in table:
        for raw in candidates:
            path = Path(raw)
            if path.exists():
                return name, path
        # PATH 里的命令名兜底
        for command in ("chrome", "google-chrome", "msedge", "chromium"):
            found = shutil.which(command)
            if found and name.lower() in os.path.basename(found).lower():
                return name, Path(found)
    return None


def cdp_available(port: int = 9222, timeout: float = 0.6) -> str:
    """检查端口上是否已经有可用的调试端点，返回 webSocketDebuggerUrl。"""
    try:
        import requests

        response = requests.get(f"http://127.0.0.1:{port}/json/version", timeout=timeout)
        response.raise_for_status()
        return str(response.json().get("webSocketDebuggerUrl") or "")
    except Exception:  # noqa: BLE001 - 端口没开就是没开
        return ""


def _port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.3)
        return probe.connect_ex(("127.0.0.1", port)) != 0


#: 浏览器自身的内置页面，不能拿来导航
INTERNAL_PREFIXES = ("edge://", "chrome://", "devtools://", "chrome-extension://")


def _page_target(port: int, timeout: float = 20.0, prefer_url: str = "") -> str:
    """等浏览器起来，挑一个真正的网页 target。

    Edge 首次启动会弹 `edge://sync-confirmation-dialog/`，那也是 page，
    但它不能导航——直接取第一个 page 会把命令发到对话框上。
    """
    import requests

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            targets = requests.get(f"http://127.0.0.1:{port}/json/list", timeout=1).json()
            pages = [
                target
                for target in targets
                if target.get("type") == "page" and target.get("webSocketDebuggerUrl")
            ]
            if pages:
                wanted = (prefer_url or "").split("#")[0]
                for target in pages:
                    url = str(target.get("url") or "")
                    if wanted and url.split("#")[0] == wanted:
                        return str(target["webSocketDebuggerUrl"])
                for target in pages:
                    url = str(target.get("url") or "").lower()
                    if not url.startswith(INTERNAL_PREFIXES):
                        return str(target["webSocketDebuggerUrl"])
                # 只剩 edge:// 之类内置页时等一会儿，导航后会变成正常页面
        except Exception:  # noqa: BLE001 - 浏览器还没就绪
            pass
        time.sleep(0.3)

    # 超时前再兜一次：内置页（同步确认对话框之类）也能导航到目标地址，
    # 总比直接失败强。
    try:
        targets = requests.get(f"http://127.0.0.1:{port}/json/list", timeout=2).json()
        for target in targets:
            if target.get("type") == "page" and target.get("webSocketDebuggerUrl"):
                return str(target["webSocketDebuggerUrl"])
    except Exception:  # noqa: BLE001
        pass
    raise CdpError("浏览器没有就绪：拿不到可用的页面（端口可能被占用）")


def launch_browser(
    path: Path,
    *,
    port: int,
    profile_dir: Path,
    url: str = "about:blank",
) -> subprocess.Popen[bytes]:
    """用独立 profile 启动浏览器，开一个可见窗口。"""
    # 必须是绝对路径：相对路径时浏览器可能悄悄退出（把命令转给已有实例）
    profile_dir = profile_dir.expanduser().resolve()
    profile_dir.mkdir(parents=True, exist_ok=True)
    args = [
        str(path),
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile_dir}",
        "--no-first-run",
        "--no-default-browser-check",
        # websocket-client 不发 Origin；有些版本会因此拒绝 CDP 连接
        "--remote-allow-origins=*",
        # 关掉「Chrome 正受自动化软件控制」这条提示的底层开关
        "--disable-blink-features=AutomationControlled",
        "--window-size=1180,860",
        url,
    ]
    try:
        # 不要加 CREATE_NO_WINDOW：Windows 下带了它浏览器会起不来窗口，
        # /json/list 里就永远没有可用的 page target。
        return subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except OSError as exc:
        raise CdpError(f"启动浏览器失败: {exc}") from exc


# --------------------------------------------------------------------------- CDP


class Session:
    """极简 CDP 客户端：发命令、收结果，够本轮用。"""

    def __init__(self, ws_url: str, timeout: float = 20.0) -> None:
        import websocket

        try:
            self._ws = websocket.create_connection(ws_url, timeout=timeout)
        except Exception as exc:  # noqa: BLE001
            raise CdpError(f"连接调试通道失败: {exc}") from exc
        self._id = 0

    def close(self) -> None:
        try:
            self._ws.close()
        except Exception:  # noqa: BLE001
            pass

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._id += 1
        message_id = self._id
        self._ws.send(json.dumps({"id": message_id, "method": method, "params": params or {}}))
        while True:
            raw = self._ws.recv()
            if not raw:
                raise CdpError(f"{method} 没有返回")
            data = json.loads(raw)
            if data.get("id") != message_id:
                continue  # 事件推送，跳过
            if "error" in data:
                raise CdpError(f"{method} 失败: {data['error'].get('message')}")
            return dict(data.get("result") or {})

    def evaluate(self, expression: str) -> Any:
        result = self.call(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        return (result.get("result") or {}).get("value")

    def cookies(self, url: str) -> dict[str, str]:
        try:
            result = self.call("Network.getCookies", {"urls": [url]})
        except CdpError:
            return {}
        return {
            str(item.get("name")): str(item.get("value"))
            for item in result.get("cookies") or []
            if item.get("name")
        }


def _looks_like_challenge(title: str, body: str) -> bool:
    low_title = (title or "").lower()
    low_body = (body or "").lower()
    # 标题里的特征（Just a moment / 正在进行安全验证）也可能出现在正文，
    # 所以两套特征都往两边比一遍。
    marks = CHALLENGE_BODY + CHALLENGE_TITLES
    return any(mark in low_title for mark in marks) or any(mark in low_body for mark in marks)


def wait_clearance(
    session: Session,
    url: str,
    *,
    timeout: float = 90.0,
    cancel: CancelToken | None = None,
    on_log: Any = None,
) -> Clearance:
    """导航到目标页并等 cf_clearance。

    拿到 cookie 就返回；期间页面还停在挑战页就一直等——Turnstile 可能要人点。
    """

    def log(message: str) -> None:
        if on_log is not None:
            on_log(message)

    session.call("Network.enable")
    session.call("Page.enable")
    try:
        session.call("Page.addScriptToEvaluateOnNewDocument", {"source": STEALTH_JS})
    except CdpError:
        pass  # 老版本浏览器不支持就先跳过
    session.call("Page.navigate", {"url": url})
    log(f"浏览器已打开，等待通过人机验证: {url}")

    started = time.time()
    challenge_seen = False
    last_note = 0.0
    while True:
        if cancel is not None:
            cancel.raise_if_cancelled()
        elapsed = time.time() - started
        if elapsed > timeout:
            raise CdpError(
                f"等了 {int(timeout)} 秒还没通过验证。"
                "请在浏览器窗口里手动点一下「验证你是人类」，再重试。"
            )

        cookies = session.cookies(url)
        try:
            probe = session.evaluate(
                "({title: document.title,"
                " body: document.body ? document.body.innerText.slice(0, 400) : '',"
                " ua: navigator.userAgent})"
            ) or {}
        except CdpError:
            probe = {}

        title = str(probe.get("title") or "")
        body = str(probe.get("body") or "")
        user_agent = str(probe.get("ua") or "")
        blocked = _looks_like_challenge(title, body)
        challenge_seen = challenge_seen or blocked

        if any(mark in title.lower() for mark in BROWSER_FAILURE_TITLES):
            raise CdpError(
                f"浏览器打不开该页面（{title}）：检查网络、代理或证书；"
                "也可以在设置里手填 Cookie"
            )

        if cookies.get("cf_clearance") and not blocked:
            log(f"已通过验证（{elapsed:.0f}s），拿到 {len(cookies)} 个 cookie")
            return Clearance(
                url=url,
                user_agent=user_agent,
                cookies=cookies,
                challenge_seen=challenge_seen,
                waited=elapsed,
            )

        # 页面已经正常，但 cf_clearance 往往是挑战脚本跑完才种下的，
        # 刚 load 完那一瞬间还看不到——所以这里给一段宽限，别急着说「无需验证」。
        cf_traces = any(
            name.startswith(("cf_", "__cf")) for name in cookies
        )
        if not blocked and title and elapsed > NOTICE_GRACE and not cf_traces:
            log(f"站点没开人机验证，直接使用 {len(cookies)} 个 cookie")
            return Clearance(
                url=url,
                user_agent=user_agent,
                cookies=cookies,
                challenge_seen=False,
                waited=elapsed,
            )

        now = time.time()
        if blocked and now - last_note > 8:
            last_note = now
            log(f"仍在验证页（{int(elapsed)}s）：{title or '等待挑战完成'}…")
        time.sleep(0.8)


def obtain(
    url: str,
    *,
    port: int = 9222,
    prefer_browser: str = "auto",
    profile_dir: Path | None = None,
    timeout: float = 90.0,
    cancel: CancelToken | None = None,
    on_log: Any = None,
    keep_open: bool = False,
) -> Clearance:
    """拿到能过 CF 的 cookie。已有调试端口就复用，没有就临时开一个窗口。"""

    def log(message: str) -> None:
        if on_log is not None:
            on_log(message)

    owned: subprocess.Popen[bytes] | None = None
    reused = bool(cdp_available(port))

    if reused:
        log(f"复用已开启调试端口的浏览器（端口 {port}）")
    else:
        found = find_browser(prefer_browser)
        if found is None:
            raise CdpError(
                "没找到 Chrome / Edge。装一个 Chromium 系浏览器，"
                "或在设置里手填 Cookie。"
            )
        name, path = found
        if not _port_free(port):
            raise CdpError(f"端口 {port} 已被占用，换一个调试端口")
        log(f"启动 {name}（独立 profile，端口 {port}）")
        owned = launch_browser(
            path,
            port=port,
            profile_dir=profile_dir or Path.home() / ".cosfan-cdp",
            url=url,
        )

    # 页面级 target 才能跑 Page.* / Network.*；browser 级端点不行
    ws_url = _page_target(port, timeout=25.0, prefer_url=url)
    session = Session(ws_url)
    try:
        return wait_clearance(session, url, timeout=timeout, cancel=cancel, on_log=on_log)
    finally:
        session.close()
        if owned is not None and not keep_open:
            try:
                owned.terminate()
                owned.wait(timeout=5)
            except Exception:  # noqa: BLE001 - 关不掉就算了，别影响主流程
                pass


def is_challenge_response(status: int, body: str) -> bool:
    """判断一个 HTTP 响应是不是 CF 挑战页。"""
    if status in CHALLENGE_STATUS:
        return True
    return _looks_like_challenge("", body[:4000])


__all__ = [
    "BROWSER_FAILURE_TITLES",
    "NOTICE_GRACE",
    "CHALLENGE_STATUS",
    "Clearance",
    "CdpError",
    "Session",
    "cdp_available",
    "find_browser",
    "is_challenge_response",
    "launch_browser",
    "obtain",
    "wait_clearance",
]
