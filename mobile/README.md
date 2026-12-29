# Cosfan Android

默认站点为 https://www.foode.cc 。APP 使用 /api/mobile/ 下的图集、会话、会员、互动和个人记录接口。需要同步部署主项目中的 src/pages/api/mobile 代码。旧站 account 返回 404 时账户和会员等页面由站内网页承接。下载验证直接调用 /api/download-proof，校验脚本由 Metro 使用仓库根目录依赖打包，构建前请在仓库根目录安装依赖，外部收银台由系统浏览器打开。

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

图集左右翻页，轻点显示或隐藏浮层，点击页码跳转，双击缩放，双指捏合，放大后单指拖动。检查长图与横图边界、反向翻页、弱网失败重试和大图集的内存回落。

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
  ./gradlew.bat :app:createBundleReleaseJsAndAssets --rerun :app:assembleRelease -PreactNativeArchitectures=arm64-v8a -I ../release.gradle
  if ($LASTEXITCODE) { throw 'Release build failed' }
} finally {
  Pop-Location
}
./sign-release.ps1
~~~

输出位于 dist/apk/Foode-arm64-release.apk。升级必须沿用同一证书。密钥位于当前用户的 .android/foode-release/foode.p12，密码由 Windows DPAPI 保护。迁移电脑之前应将密钥与可恢复的密码安全备份到密码管理器，单独复制 password.dpapi 无法跨 Windows 账户恢复。仅首次创建全新应用签名时使用 -Initialize。
