"""将已验证的百度网盘成品提交至 Cosfan 人工审核。"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import threading
from urllib.parse import urlsplit

_SUBMIT = threading.Lock()


class ReviewSite:
    def __init__(self, url, token):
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

    def post(self, action, body, content_type):
        cls = http.client.HTTPSConnection if self.endpoint.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.endpoint.hostname, self.endpoint.port, timeout=90)
        try:
            conn.request("POST", "/api/ingest/" + action, body,
                         {"Content-Type": content_type, "x-ingest-token": self.token})
            response = conn.getresponse()
            try:
                result = json.loads(response.read(1024 * 1024))
            except ValueError:
                raise RuntimeError(f"网站 {action} 接口响应异常（HTTP {response.status}）") from None
            if response.status != 200 or not result.get("ok"):
                raise RuntimeError(result.get("message") or f"网站响应 HTTP {response.status}")
            return result
        finally:
            conn.close()

    def submit(self, title, images, share, report):
        images = [p for p in images if Path(p).suffix.lower() != ".gif"]
        urls = []
        for index, filename in enumerate(images, 1):
            report(f"上传待审图集 {index}/{len(images)}")
            boundary = secrets.token_hex(16)
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                    f'filename="{index}.avif"\r\nContent-Type: image/avif\r\n\r\n').encode()
            body += Path(filename).read_bytes() + f"\r\n--{boundary}--\r\n".encode()
            result = self.post("upload", body, f"multipart/form-data; boundary={boundary}")
            urls.append(result["url"])
        payload = {"title": title, "status": "PENDING", "downloads": [share], "images": urls}
        result = self.post("article", json.dumps(payload).encode(), "application/json")
        if result.get("status") != "PENDING" or not result.get("id"):
            raise RuntimeError("网站未确认待审状态，请核对网站版本与后台记录")
        fallback = "（未识别，使用首位）" if result.get("coserFallback") else ""
        return f"文章 #{result['id']} 已提交待审，Coser {result.get('coserName', '')}{fallback}"


class Delivery:
    def __init__(self, drive, site, state_dir):
        self.drive = drive
        self.site = site
        self.directory = drive.directory
        self.state_dir = state_dir / "deliveries"

    def send(self, archive, title, images, report, retry=False):
        archive = Path(archive).resolve()
        stat = archive.stat()
        identity = [str(archive), stat.st_size, stat.st_mtime_ns, str(self.directory)]
        key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
        receipt = self.state_dir / (key + ".json")

        def save():
            tmp = receipt.with_suffix(".tmp")
            with open(tmp, "w", opener=lambda path, flags: os.open(path, flags, 0o600)) as handle:
                json.dump(record, handle, ensure_ascii=True)
            os.replace(tmp, receipt)

        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if retry and receipt.exists():
            record = json.loads(receipt.read_text(encoding="utf8"))
        else:
            record = {"title": title[:200], "images": [str(p) for p in images[:300]]}
            save()
        if not record.get("remote"):
            record["remote"] = self.drive.upload(archive, report)
            save()
        report(f"百度网盘已校验 {record['remote']}")
        if self.site:
            with _SUBMIT:
                if not record.get("share"):
                    report("正在创建百度网盘永久分享")
                    record["share"] = self.drive.share(record["remote"], stat.st_size)
                    save()
                if not record.get("submitted"):
                    record["submitted"] = self.site.submit(record["title"], record["images"], record["share"], report)
                    save()
                return record["submitted"]
        return f"上传完成 {record['remote']}"
