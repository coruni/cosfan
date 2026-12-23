"""将已验证的百度网盘成品提交至 Cosfan 人工审核。"""
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import http.client
import json
import os
import re
from pathlib import Path
import secrets
import threading
from urllib.parse import urlsplit

if __package__:
    from .task_locks import task_lock
else:
    from task_locks import task_lock

IMAGE_PARALLEL = 36

_SUBMIT = threading.Lock()

DEFAULT_AUTH = "x-ingest-token"
# mode -> (header name, value needs "Bearer " prefix)
AUTH_MODES = {
    "x-ingest-token": ("X-Ingest-Token", False),
    "x-api-key": ("X-API-Key", False),
    "authorization: bearer": ("Authorization", True),
    "authorization": ("Authorization", True),
    "bearer": ("Authorization", True),
}


def auth_mode(value):
    mode = (value or DEFAULT_AUTH).strip().lower()
    if mode not in AUTH_MODES:
        raise ValueError("授权头需为 X-Ingest-Token、X-API-Key 或 Authorization: Bearer 之一")
    return mode


def article_title(value):
    title = re.sub(r"[\s_＿]+", " ", value).strip()[:200].rstrip()
    if not title:
        raise ValueError("去除下划线后标题为空，请检查文件名")
    return title


class ReviewSite:
    def __init__(self, url, token, auth=DEFAULT_AUTH, image_parallel=IMAGE_PARALLEL):
        endpoint = urlsplit(url.strip())
        if (not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query
                or endpoint.fragment or endpoint.path.strip("/")
                or not (endpoint.scheme == "https" or (endpoint.scheme == "http"
                        and endpoint.hostname in ("localhost", "127.0.0.1", "::1")))):
            raise ValueError("请填写网站根地址，公网网站须使用 HTTPS")
        self.endpoint = endpoint
        self.token = token.strip()
        if not self.token:
            raise ValueError("请填写网站采集密钥")
        self.auth = auth_mode(auth)
        if (isinstance(image_parallel, bool) or not isinstance(image_parallel, int)
                or not 1 <= image_parallel <= IMAGE_PARALLEL):
            raise ValueError(f"图集并发需为 1-{IMAGE_PARALLEL} 之间的整数")
        self.image_parallel = image_parallel

    def auth_header(self):
        name, bearer = AUTH_MODES[self.auth]
        return name, (f"Bearer {self.token}" if bearer else self.token)

    def post(self, action, body, content_type):
        cls = http.client.HTTPSConnection if self.endpoint.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.endpoint.hostname, self.endpoint.port, timeout=90)
        header, value = self.auth_header()
        try:
            conn.request("POST", "/api/ingest/" + action, body,
                         {"Content-Type": content_type, header: value})
            response = conn.getresponse()
            try:
                result = json.loads(response.read(1024 * 1024))
            except ValueError:
                raise RuntimeError(f"网站 {action} 接口响应异常（HTTP {response.status}）") from None
            if response.status != 200 or not result.get("ok"):
                message = result.get("message") or f"网站响应 HTTP {response.status}"
                if response.status == 401 or message == "未授权":
                    raise RuntimeError(
                        "网站拒绝访问（未授权）：请核对「采集密钥」与网站后台配置的 ingest_token 是否一致；"
                        "网站端未配置采集密钥时也会一律返回未授权"
                    )
                raise RuntimeError(message)
            return result
        finally:
            conn.close()

    def submit(self, title, images, share, report, *, urls=None, checkpoint=None):
        original = title[:200]
        title = article_title(title)
        images = [p for p in images if Path(p).suffix.lower() != ".gif"]
        urls = [] if urls is None else urls
        start = len(urls)
        if start < len(images):
            results = {}
            lock = threading.Lock()

            def upload_image(index):
                report(f"上传待审图集 {index + 1}/{len(images)}")
                boundary = secrets.token_hex(16)
                body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                        f'filename="{index + 1}.avif"\r\nContent-Type: image/avif\r\n\r\n').encode()
                body += Path(images[index]).read_bytes() + f"\r\n--{boundary}--\r\n".encode()
                return self.post("upload", body, f"multipart/form-data; boundary={boundary}")["url"]

            pending = list(range(start, len(images)))
            with ThreadPoolExecutor(max_workers=min(self.image_parallel, len(pending)),
                                    thread_name_prefix="site-image") as pool:
                futures = {pool.submit(upload_image, index): index for index in pending}
                try:
                    for future in as_completed(futures):
                        index = futures[future]
                        value = future.result()
                        with lock:
                            # Keep urls in the original image order so retries can
                            # resume from a contiguous prefix.
                            results[index] = value
                            while len(urls) in results:
                                urls.append(results.pop(len(urls)))
                            if checkpoint:
                                checkpoint()
                except Exception:
                    for future in futures:
                        future.cancel()
                    raise
        payload = {"title": title, "status": "PENDING", "downloads": [share], "images": urls}
        if original != title:
            payload["sourceTitle"] = original
        report("正在提交待审文章")
        result = self.post("article", json.dumps(payload).encode(), "application/json")
        if result.get("status") != "PENDING" or not result.get("id"):
            raise RuntimeError("网站未确认待审状态，请核对网站版本与后台记录")
        fallback = "（未识别，使用首位）" if result.get("coserFallback") else ""
        work = result.get("workName") or "未匹配"
        character = result.get("characterName") or "待人工核对"
        return (f"文章 #{result['id']} 已提交待审，Coser {result.get('coserName', '')}{fallback}，"
                f"作品 {work}，角色 {character}")


class Delivery:
    def __init__(self, drive, site, state_dir, *, directory=None):
        self.drive = drive
        self.site = site
        self.directory = drive.directory if drive else directory
        self.state_dir = state_dir / "deliveries"

    @staticmethod
    def receipt_name(archive, directory):
        archive = Path(archive).resolve()
        stat = archive.stat()
        identity = [str(archive), stat.st_size, stat.st_mtime_ns, str(directory)]
        return hashlib.sha256(json.dumps(identity).encode()).hexdigest() + ".json"

    @staticmethod
    def next_stage(record):
        if not record.get("remote"):
            return "网盘上传"
        if not record.get("share"):
            return "创建分享" if record.get("site", True) else "确认上传"
        if len(record.get("urls", [])) < len(record.get("images", [])):
            return "图集上传"
        return "文章投稿" if not record.get("submitted") else "确认投稿"

    def send(self, archive, title, images, report, retry=False, require_receipt=False):
        archive = Path(archive).resolve()
        receipt = self.state_dir / self.receipt_name(archive, self.directory)
        with task_lock("receipt", receipt):
            return self._send(receipt, archive, title, images, report, retry, require_receipt)

    def _send(self, receipt, archive, title, images, report, retry, require_receipt):
        site = self.site.endpoint.geturl().rstrip("/") if self.site else ""
        stat = archive.stat()

        def save():
            tmp = receipt.with_suffix(".tmp")
            with open(tmp, "w", opener=lambda path, flags: os.open(path, flags, 0o600)) as handle:
                json.dump(record, handle, ensure_ascii=True)
            os.replace(tmp, receipt)

        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if retry and receipt.exists():
            record = json.loads(receipt.read_text(encoding="utf8"))
            if record.get("site") and record["site"] != site:
                raise RuntimeError("请启用自动投稿并恢复此任务原来的网站地址")
            if record.get("share") and not self.site:
                raise RuntimeError("此任务尚需投稿，请启用自动投稿")
            if "site" not in record:
                record["site"] = site
                save()
        elif require_receipt:
            raise RuntimeError("找不到原上传记录，请检查成品是否被修改、网盘目录是否与原任务一致")
        else:
            record = {"title": title, "images": [str(p) for p in images[:300]], "site": site}
            save()
        if not self.drive and not record.get("share"):
            raise RuntimeError("需要网盘授权才能继续上传或分享")
        if not record.get("remote"):
            report("正在上传百度网盘")
            record["remote"] = self.drive.upload(archive, report)
            save()
        report(f"百度网盘已校验 {record['remote']}")
        if self.site and (record.get("site") or not require_receipt):
            with _SUBMIT:
                if not record.get("share"):
                    report("正在创建百度网盘永久分享")
                    record["share"] = self.drive.share(record["remote"], stat.st_size)
                    save()
                if not record.get("submitted"):
                    record["submitted"] = self.site.submit(
                        record["title"], record["images"], record["share"], report,
                        urls=record.setdefault("urls", []), checkpoint=save)
                    save()
                return record["submitted"]
        return f"上传完成 {record['remote']}"
