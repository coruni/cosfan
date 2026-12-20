# 图片分级与复核

主模型取最高分，部位模型优先比较敏感裸露标签，不累加概率，也不跨模型比较分数。同分优先风险较高的类别。旧配置可用 prisma/retire-moderation-thresholds.sql 清理。

- 主模型默认把 neutral、drawing 归为安全，sexy 归为擦边，porn、hentai 归为明确裸露。主模型未返回有效分数时，任务自动重试，超过重试上限后记录失败。
- 单独露臀归为擦边。生殖器或肛门裸露按 NSFW 处理，即使遮挡或臀部标签得分更高；只有明确的乳头标签（NIPPLE / NIPPLE_EXPOSED）才作为胸部露点证据。
- NudeNet 3.4.2 共输出 18 个标签，没有乳头类标签，其中参与分级的只有 10 个：`FEMALE_GENITALIA_EXPOSED`、`MALE_GENITALIA_EXPOSED`、`ANUS_EXPOSED` 为明确裸露；`FEMALE_BREAST_EXPOSED`、`MALE_BREAST_EXPOSED`、`BUTTOCKS_EXPOSED` 及四个 `*_COVERED` 遮挡标签为擦边。`FACE_*`、`BELLY_*`、`ARMPITS_*`、`FEET_*` 不参与判定。
- NudeNet 的 `FEMALE_BREAST_EXPOSED`、`MALE_BREAST_EXPOSED` 只说明胸部没有整片衣物遮挡，只穿内衣/比基尼也可能命中。单独命中按擦边处理，不判 NSFW；部位模型中最高分仍优先取敏感裸露（生殖器、肛门），组内按分数取最高。代码里的 `NIPPLE` / `NIPPLE_EXPOSED` / `PUSSY` 是兼容其它部位模型的别名，NudeNet 不会输出。
- 明确检出生殖器或肛门时直接判明确裸露，明确乳头标签判部分暴露，即使主模型判为安全或擦边。主模型判明确裸露且检出胸部裸露时保留明确裸露。
- 部位检测成功且没有相关裸露证据（空结果、仅无关部位或遮挡）时，主模型的敏感结果下调为擦边。已配置部位检测服务时，服务故障会触发任务重试。
- 部分暴露和明确裸露均按 NSFW 处理，默认生成模糊图。旧版 REVIEW 记录按部分暴露显示并保留 NSFW 保护。

## 识别服务

默认使用 NSFWPY 0.1.6 的 MobileNetV2 和 NudeNet 3.4.2 的 320n。按 3 核 4 GB 同机部署配置，每个容器最多使用 1 核、512 MiB 内存，推理线程为 1。站点用一个审核 worker 逐张串行调用，每批 5 张，余下图片自动续审。两个容器的上限不含站点、数据库和构建过程。

在运行站点的服务器上用 Docker Compose V2 和 BuildKit 构建。Compose 服务名为 `mobilenetv2` 和 `nudenet`。首次构建需要联网下载模型和依赖，运行时在本地推理。服务仅绑定宿主机回环地址。若旧版 `nsfwpy` 容器仍在运行，先停止它以释放 8000 端口。

```sh
docker compose -f docker-compose.moderation.yml up -d --build --wait
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8001/health
```

```dotenv
NSFWPY_URL=http://127.0.0.1:8000
NSFWPY_MAX_IMAGES=5
NSFWPY_WORKER=true
NUDENET_URL=http://127.0.0.1:8001
```

两项健康检查均应显示 healthy 和 CPUExecutionProvider。将上面的变量写入站点 .env 后重启站点。未配置 NUDENET_URL 时只使用主模型，未配置 NSFWPY_URL 时不启动自动审核。服务会接收原图，应只在受信的内部网络使用。

Windows 本地也可以用 PowerShell 运行 `./scripts/start-moderation.ps1`。首次安装需要 uv。脚本将依赖和权重保存在当前用户的 LocalAppData 下，重启电脑后再次运行即可。与 Docker 方式任选其一。

## 历史图片

在「媒体管理」展开「上次判定」查看模型分数和判定原因。历史判定不会自动更新。旧记录可能只有命中标签，重审才会补全分数。可按图集重审，也可重审本页原图关联的所有图集，每篇图集只入队一次。任务异步执行，完成后刷新查看。

人工修改图片等级会锁定该图。切换为「未审」解除锁定，之后可重审。未关联图集的独立媒体可手动设置等级。重审不会清除人工指定或来源不明的图集 NSFW 标记。仅当系统能确认是上次自动标记、图集此后未更新、所有图片均审核通过时，才自动解除。历史图集如仍被标记，请同时核对图集编辑页的 NSFW 开关。

在文章编辑页手动切换「发布到 NSFW」并保存后，后续图片分级和重审仍会记录图片结果，文章采用保存的手动设置。升级已有数据库时，先执行本次 `prisma/extend.sql`，再启动新版站点。

在「Coser 管理」开启「所有文章均为 NSFW」后，该 Coser 名下现有及后续归属的文章都会按 NSFW 处理。切回「按文章标记」会恢复使用文章自身的审核或人工标记。

自动审核在封面和整组图集审核完成后才更新文章标记。手动修改单张图片等级会安排关联图集重审。若有图片审核失败，文章保留原有标记，可在处理失败图片后重审。

媒体管理的「重试未审图片」会将存在未完成图片的关联图集加入队列。补审复用已审核图片的结果，保留人工锁定。独立上传且未被文章引用的图片可在媒体管理中手动分级。
