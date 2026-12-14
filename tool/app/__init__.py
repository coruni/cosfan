"""文章处理工具。

一条流水线：采集 → 网盘下载 → 解压（密码试错）→ 清广告 → 重命名 → 展平 → 打包 → 上传。

模块划分：
    core       跨平台基础设施（二进制发现、配置、日志、事件总线、进程调用）
    pipeline   各处理阶段（每阶段独立、可单独测试）
    netdisk    网盘适配器（百度 / OneDrive /  SharePoint / 夸克 / 阿里）
    ui         Pyzed 界面（Rust/Iced 渲染，声明式）
"""

__version__ = "2.0.0"
__all__ = ["__version__"]
