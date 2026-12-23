"""Shared local and Telegram processing records. Queue admission is never success."""
import hashlib
import sqlite3
from contextlib import contextmanager, closing
from pathlib import Path

if __package__:
    from .task_locks import task_lock
else:
    from task_locks import task_lock


def packable(path):
    name = path.name.lower()
    return (not name.endswith(".7z.lz4")
            and not (name.startswith(".tg-") and name.endswith(".part"))
            and path.is_file())


@contextmanager
def history(directory):
    directory.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(directory / "processing.sqlite3", timeout=15)) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS jobs (
            digest TEXT PRIMARY KEY, status TEXT, output TEXT, updated TEXT)""")
        db.execute("""CREATE TABLE IF NOT EXISTS sources (
            path TEXT PRIMARY KEY COLLATE NOCASE, size INTEGER, modified INTEGER, digest TEXT)""")
        yield db


def stamp(path):
    stat = path.stat()
    return stat.st_size, stat.st_mtime_ns


def status_for(db, path):
    row = db.execute("""SELECT size, modified, status FROM sources JOIN jobs USING(digest)
                        WHERE path=?""", (str(path),)).fetchone()
    if row and (not path.exists() or stamp(path) == row[:2]):
        return row[2]


def fingerprint(paths):
    hashes = []
    for path in paths:
        files = (p for p in path.rglob("*") if packable(p)) if path.is_dir() else (path,)
        for file in files:
            before = stamp(file)
            digest = hashlib.sha256()
            with file.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            if before != stamp(file):
                raise ValueError(f"文件仍在变化，稍后重试 {file}")
            hashes.append(digest.digest())
    if not hashes:
        raise ValueError("过滤临时文件后没有可处理的文件")
    # Image renaming changes directory order. Volume order, however, is significant.
    if paths[0].is_dir():
        hashes.sort()
    return hashlib.sha256(b"".join(hashes)).hexdigest()


def run_once(directory, paths, operation, log, heavy_lock, strip):
    paths = tuple(p.resolve() for p in paths)
    with heavy_lock:
        key = fingerprint(paths)
        sources = [(str(p), *stamp(p), key) for p in paths]
    # Concurrent identical copies wait for the first result and can retry after failure.
    with task_lock("history", key), history(directory) as db:
        with db:
            db.executemany("INSERT OR REPLACE INTO sources VALUES (?,?,?,?)", sources)
        previous = db.execute("SELECT status, output FROM jobs WHERE digest=?", (key,)).fetchone()
        if previous and previous[0] == "待重试上传":
            raise PendingUpload(f"已有成品，请在队列中重试 {previous[1]}", previous[1])
        if previous and previous[0] == "已处理":
            log(f"[跳过] 内容相同，已处理 {previous[1]}")
            return Path(previous[1])

        def save(status, output, digest=key):
            with db:
                db.execute("INSERT OR REPLACE INTO jobs VALUES (?,?,?,datetime('now','localtime'))",
                           (digest, status, str(output)))

        try:
            result = operation()
        except PendingUpload as exc:
            save("待重试上传", exc.output)
            if strip and paths[0].is_dir():
                with heavy_lock:
                    save("待重试上传", exc.output, fingerprint(paths))
            raise
        except Exception:
            save("处理失败", "")
            raise
        save("已处理", result)
        if strip and paths[0].is_dir():
            with heavy_lock:
                save("已处理", result, fingerprint(paths))
        return result


class PendingUpload(RuntimeError):
    def __init__(self, message, output):
        super().__init__(message)
        self.output = output


def uploaded(directory, output):
    with history(directory) as db, db:
        db.execute("""UPDATE jobs SET status='已处理', updated=datetime('now','localtime')
                      WHERE output=? AND status='待重试上传'""", (str(output),))


def pending_outputs(directory):
    """One queue item per failed archive, including jobs made before queue retries."""
    with history(directory) as db:
        return db.execute("""SELECT MIN(path), output FROM sources JOIN jobs USING(digest)
                             WHERE status='待重试上传' GROUP BY output""").fetchall()
