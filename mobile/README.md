# Foode Android

默认站点为 https://www.foode.cc 。APP 使用 /api/mobile/ 下的图集、会话、会员、互动和个人记录接口。需要同步部署主项目中的 src/pages/api/mobile 代码。用户设置、任务与关注、发现及会员中心直接访问移动端接口，需同步部署服务端并使用当前 Prisma 表结构。下载验证直接调用 /api/download-proof，校验脚本由 Metro 使用仓库根目录依赖打包，构建前请在仓库根目录安装依赖，外部收银台由系统浏览器打开。

## 设置与离线阅读

「我的 → 用户设置」管理资料、通知、内容偏好、密码及注销登录。「我的 → 系统设置」管理外观、双击行为、预加载、存储额度与临时缓存。系统设置无需登录。

在公开图集里点「更多 → 保存到离线图集」。从「收藏 → 离线」或「我的 → 离线图集」打开已完成的副本，支持断网阅读、跳页和缩放。离线副本使用应用文档目录，兼容读取旧版缓存目录。清理临时图片缓存不删除离线副本。仅服务端明确允许离线的公开预览可以保存，受限内容仍需联网验证。

## 独立 Debug 包

在 mobile 目录执行 npm ci。首次生成原生工程时运行 npx expo prebuild --platform android --no-install。配置 Android SDK 和 JDK 后在 PowerShell 运行以下命令。切换站点时强制重新生成 JS 包，地址会打进 APK，请勿填入密钥。

~~~powershell
$env:EXPO_PUBLIC_API_URL='https://www.foode.cc'
$env:NODE_ENV='production'
Set-Location android
./gradlew.bat :app:createBundleDebugJsAndAssets --rerun :app:assembleDebug '-PreactNativeArchitectures=x86_64,arm64-v8a'
adb install -r app/build/outputs/apk/debug/app-debug.apk
~~~

无需 Expo Go 或 Metro。本地联调时先在仓库根目录运行 npx astro dev --background --host 127.0.0.1，执行 adb reverse tcp:4321 tcp:4321，将构建地址改为 http://127.0.0.1:4321 。本地与线上包使用相同应用 ID，安装会互相覆盖。

## 验收

图集顶部可切换左滑、右滑和上下滚动。纵向模式按图片比例铺满宽度，连续滚动。检查横图和长图相邻时的接缝、快速滑动、跳页和重新打开时的阅读位置。轻点显示或隐藏浮层，双击缩放，双指捏合，放大后单指拖动。

界面跟随系统亮暗模式。Web 端更新 src/styles/globals.css 配色后，在 mobile 目录运行 `node sync-colors.mjs` 并提交生成的 src/colors.json。脚本复用仓库根目录的 esbuild。

本地测试库启用注册且关闭注册验证时，可在仓库根目录执行以下测试。测试建立临时账户及图集，结束后清理。

~~~powershell
$env:TEST_MOBILE_LOCAL='1'
node --env-file=.env --test tests/mobile-local.test.mjs
~~~

## ARM64 正式签名包

在 mobile 目录运行以下 PowerShell 7 命令。需要 JDK 17 和 ANDROID_HOME。`release.gradle` 让 Gradle 直接用仓库内的 `foode-release.keystore` 给 release 包签名，不再有单独的签名脚本或签名步骤。

~~~powershell
$env:EXPO_PUBLIC_API_URL='https://www.foode.cc'
$env:NODE_ENV='production'
$env:NODE_OPTIONS='--max-old-space-size=4096'
Push-Location android
try {
  ./gradlew.bat :app:assembleRelease -I ../release.gradle -PreactNativeArchitectures=arm64-v8a '-Pexpo.useLegacyPackaging=true' '-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g'
  if ($LASTEXITCODE) { throw 'Release build failed' }
} finally {
  Pop-Location
}
~~~

输出位于 android/app/build/outputs/apk/release/app-release.apk，已由 Gradle 签名，证书与仓库中的公开证书 `foode-release.cer` 一致。打包内存固定为 4G：Gradle 守护进程 `-Xmx4g -XX:MaxMetaspaceSize=1g`，JS 打包（Node）`NODE_OPTIONS=--max-old-space-size=4096`，CI 与本地命令保持一致。

升级必须沿用同一密钥。仓库内 `foode-release.keystore` 与 `release.gradle` 中的密码是唯一现行配置，原 `%USERPROFILE%\.android\foode-release\` 仅作备份保留。更换密钥需要同步替换 keystore、`release.gradle` 中的密码和 `foode-release.cer`，且旧签名包将无法升级。

## GitHub Actions 按架构打包

工作流位于 `.github/workflows/mobile-apk.yml`，无需配置仓库密钥。签名密钥 `foode-release.keystore` 与密码明文保存在仓库内，由 `release.gradle` 在 Gradle 构建过程中直接签名（与本地构建使用同一份脚本），管理方式等同 debug 签名，证书与本地正式包一致（`foode-release.cer`），可以直接覆盖安装。

`ci.gradle` 把 Maven Central 重定向到 Google 镜像仓库，规避 runner 访问 `repo.maven.apache.org` 时的 TLS 握手中断；构建步骤带三次重试与依赖下载重试参数，命中网络抖动时利用已缓存依赖继续。

在 Actions → Android APK → Run workflow 手动构建，或推送 `mobile-v*` 标签触发。仅在可信代码上运行。四个架构按 arm64-v8a、armeabi-v7a、x86、x86_64 顺序串行构建，每次只构建一个架构并输出独立安装包（不并行编译、不生成 universal 合并包），同时生成 SHA256SUMS。每个包都会检查原生库是否仅含对应架构、JS 资源、签名和证书指纹；build-tools 37 的 `apksigner verify --print-certs` 输出格式为 `V3.0 Signer: certificate SHA-256 digest:` 且摘要可能折行，校验时会先去掉空白再匹配。
