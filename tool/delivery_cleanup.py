"""完整交付（百度网盘上传 + 网站投稿成功）后清理本地产物。"""
import shutil
from pathlib import Path


def web_dir_for_output(output):
    """成品 ``name.7z.lz4`` 对应的 web 副本目录 ``name_web``。"""
    output = Path(output)
    return output.parent / f"{output.name.removesuffix('.7z.lz4')}_web"


def cleanup_after_delivery(output, web_dir=None, *, delivered, log=None):
    """只有同时完成网盘上传和网站投稿时才删除成品与 web 副本。"""
    if not delivered:
        if log:
            log("未同时完成百度网盘上传和网站发布，保留 web 副本和成品。")
        return []
    removed = []
    targets = [("成品", Path(output))]
    if web_dir is not None:
        targets.append(("web 副本", Path(web_dir)))
    for label, target in targets:
        try:
            if target.is_dir():
                shutil.rmtree(target)
            elif target.exists():
                target.unlink()
            else:
                continue
        except OSError as exc:
            if log:
                log(f"[警告] {label}删除失败: {target} - {exc}")
            continue
        removed.append(target)
        if log:
            log(f"已删除{label}: {target}")
    return removed
