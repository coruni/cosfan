# tool/bin — 外部二进制（**不入库**）

这里的可执行文件全部被 git 忽略。原因：ffmpeg/ffprobe 的静态构建单文件就有
130~175MB，超过 GitHub 单文件 100MB 硬限制，推送会被 `GH001 Large files detected`
直接拒收。

程序按 `tool/app/core/binaries.py` 的顺序查找：

1. 环境变量 `SEVENZIP_PATH` / `FFMPEG_PATH` / `FFPROBE_PATH`
2. `tool/bin/<name>/<platform>/`
3. 系统 `PATH`

## 目录约定

```
bin/
├── 7z/
│   ├── windows/   7z.exe 7z.dll 7za.exe 7za.dll 7-zip.dll
│   └── linux/     7zz 7z 7z.so 7za
└── ffpmeg/        ← 历史拼写错误，代码同时认 ffmpeg/ 与 ffpmeg/
    ├── windows/   ffmpeg.exe ffprobe.exe
    └── linux/     ffmpeg ffprobe
```

## 获取方式

### 7-Zip ZS（带 zstd/lz4 的 7-Zip 分支，打包 `.7z.lz4` 必须用它）

- Windows: https://github.com/mcmilk/7-Zip-zstd/releases 下载 `7z*-x64.exe` 安装包，
  从安装目录拷出 `7z.exe 7z.dll 7za.exe 7za.dll 7-zip.dll`
- Linux: 同页的 `Linux-x64.tar.xz`，解压后取 `7zz 7z 7z.so 7za`

### ffmpeg（AVIF 压缩需要 libaom-av1）

- Windows: https://github.com/BtbN/FFmpeg-Builds/releases 取 `ffmpeg-master-latest-win64-gpl.zip`
- Linux: 同页 `ffmpeg-master-latest-linux64-gpl.tar.xz`

解压后只要 `ffmpeg` 与 `ffprobe` 两个文件，其余（doc/、presets/）可丢。

## 只装一份也行

不打算跑打包/AVIF 时完全可以不装：程序启动时会自检，缺失只影响对应阶段，
界面会显示 `✗ 未找到`；也可以用系统已装的版本，设环境变量指过去即可，例如

```bash
export FFMPEG_PATH=/usr/bin/ffmpeg
export SEVENZIP_PATH=/usr/bin/7zz
```
