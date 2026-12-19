# 图片分级与复核

主模型取最高分，部位模型优先比较敏感裸露标签，不累加概率，也不跨模型比较分数。同分优先风险较高的类别。旧配置可用 prisma/retire-moderation-thresholds.sql 清理。

- 主模型默认把 neutral、drawing 归为安全，sexy 归为擦边，porn、hentai 归为明确裸露。没有有效结果时待复核。
- 单独露臀归为擦边。生殖器或肛门裸露按 NSFW 处理，即使遮挡或臀部标签得分更高；只有明确的乳头标签（NIPPLE / NIPPLE_EXPOSED）才作为胸部露点证据。
- NudeNet 3.4.2 共输出 18 个标签，没有乳头类标签，其中参与分级的只有 10 个：`FEMALE_GENITALIA_EXPOSED`、`MALE_GENITALIA_EXPOSED`、`ANUS_EXPOSED` 为明确裸露；`FEMALE_BREAST_EXPOSED`、`MALE_BREAST_EXPOSED`、`BUTTOCKS_EXPOSED` 及四个 `*_COVERED` 遮挡标签为擦边。`FACE_*`、`BELLY_*`、`ARMPITS_*`、`FEET_*` 不参与判定。
- NudeNet 的 `FEMALE_BREAST_EXPOSED`、`MALE_BREAST_EXPOSED` 只说明胸部没有整片衣物遮挡，只穿内衣/比基尼也可能命中。单独命中按擦边处理，不判 NSFW；部位模型中最高分仍优先取敏感裸露（生殖器、肛门），组内按分数取最高。代码里的 `NIPPLE` / `NIPPLE_EXPOSED` / `PUSSY` 是兼容其它部位模型的别名，NudeNet 不会输出。
- 主模型也判为敏感时：生殖器、肛门或乳头标签按部位等级分级（生殖器/肛门为明确裸露，乳头为部分暴露）；主模型为明确裸露且命中胸部裸露标签时，两者相互印证保留明确裸露。主模型判为安全或擦边时，生殖器或肛门裸露转待复核，仍标记 NSFW；胸部裸露标签按擦边处理。
- 遮挡标签胜出时，敏感结果下调为擦边，其他结果保留。无相关部位或检测服务不可用时沿用主模型。
- 待复核、部分暴露和明确裸露均按 NSFW 处理，默认生成模糊图。

## 识别服务

只有配置了 NSFWPY_URL 的实例才能执行自动审核。已有 nsfwpy 服务可直接使用。需要双模型时，在可信的自托管环境运行以下命令，应用与服务在同一主机时可使用示例地址。

```sh
docker compose -f docker-compose.moderation.yml --profile dual up -d --build
```

```dotenv
NSFWPY_URL=http://127.0.0.1:8000
NSFWPY_WORKER=true
NUDENET_URL=http://127.0.0.1:8001
```

也可以在独立 Python 环境安装 `nudenet==3.4.2` 后运行 `python scripts/nudenet-service.py`。修改环境变量后重启应用。服务处理原图，只应开放给受信的内部网络。未配置 NUDENET_URL 时只使用主模型。

## 历史图片

在「媒体管理」展开「上次判定」查看模型分数和判定原因。历史判定不会自动更新。旧记录可能只有命中标签，重审才会补全分数。可按图集重审，也可重审本页原图关联的所有图集，每篇图集只入队一次。任务异步执行，完成后刷新查看。

人工修改图片等级会锁定该图。切换为「未审」解除锁定，之后可重审。未关联图集的独立媒体可手动设置等级。重审不会清除人工指定或来源不明的图集 NSFW 标记。仅当系统能确认是上次自动标记、图集此后未更新、所有图片均审核通过时，才自动解除。历史图集如仍被标记，请同时核对图集编辑页的 NSFW 开关。
