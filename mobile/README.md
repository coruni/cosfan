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

已创建密钥的电脑在 mobile 目录运行以下 PowerShell 7 命令。需要 JDK 17、ANDROID_HOME 和 Android Build Tools 36.0.0。release.gradle 移除模板默认的调试签名，最终 APK 由 sign-release.ps1 单独签名。

~~~powershell
$env:EXPO_PUBLIC_API_URL='https://www.foode.cc'
$env:NODE_ENV='production'
Push-Location android
try {
  ./gradlew.bat :app:createBundleReleaseJsAndAssets --rerun :app:assembleRelease -PreactNativeArchitectures=arm64-v8a '-Pexpo.useLegacyPackaging=true' -I ../release.gradle
  if ($LASTEXITCODE) { throw 'Release build failed' }
} finally {
  Pop-Location
}
./sign-release.ps1
~~~

输出位于 dist/apk/Foode-arm64-release.apk。签名脚本会先验证 APK，再将签名证书的 SHA-256 与仓库中的公开证书 foode-release.cer 比对。两项检查都通过才替换输出文件。

升级必须沿用同一密钥。密钥位于当前用户的 .android/foode-release/foode.p12，密码由 Windows DPAPI 保护。迁移电脑之前应将密钥与可恢复的密码安全备份到密码管理器，单独复制 password.dpapi 无法跨 Windows 账户恢复。已有公开证书时，脚本拒绝用 -Initialize 另建密钥。

## GitHub Actions 多架构正式包

工作流位于 `.github/workflows/mobile-apk.yml`。首次使用时，在保有本地签名密钥的 Windows 账户下登录 GitHub CLI，确认目标仓库后运行以下 PowerShell 命令。命令会写入或更新两个 GitHub Actions 仓库密钥，不会打印密码或生成明文文件。

~~~powershell
$repo = 'coruni/cosfan'
$dir = Join-Path $HOME '.android/foode-release'
$secret = Get-Content -LiteralPath "$dir/password.dpapi" | ConvertTo-SecureString
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$dir/foode.p12")) | gh secret set FOODE_KEYSTORE_BASE64 --repo $repo
if ($LASTEXITCODE) { throw 'Keystore upload failed' }
[Net.NetworkCredential]::new('', $secret).Password | gh secret set FOODE_STORE_PASS --repo $repo
if ($LASTEXITCODE) { throw 'Password upload failed' }
~~~

在 Actions → Android APK → Run workflow 手动构建，或推送 `mobile-v*` 标签触发。仅在可信代码上运行。构建产物包含 arm64-v8a、armeabi-v7a、x86、x86_64 和 universal 五个安装包及 SHA256SUMS。每个包都会检查原生库、JS 资源、签名和证书指纹。
