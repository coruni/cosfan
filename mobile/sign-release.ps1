param([switch]$Initialize)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $HOME '.android/foode-release'
$key = Join-Path $dir 'foode.p12'
$secret = Join-Path $dir 'password.dpapi'
$signer = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0/apksigner.bat'
$unsigned = Join-Path $PSScriptRoot 'android/app/build/outputs/apk/release/app-release-unsigned.apk'
$output = Join-Path $PSScriptRoot 'dist/apk/Foode-arm64-release.apk'
$cert = Join-Path $PSScriptRoot 'foode-release.cer'
$temp = "$output.$([guid]::NewGuid()).apk"
try {
    if ($Initialize) {
        if (Test-Path -LiteralPath $cert) { throw 'Release certificate pinned. Restore the original key.' }
        if (Test-Path -LiteralPath $dir) { throw 'Signing folder already exists. Refusing to replace it.' }
        New-Item -ItemType Directory -Path $dir | Out-Null
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        icacls.exe $dir /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null
        if ($LASTEXITCODE) { throw 'Cannot secure signing directory.' }
        $env:FOODE_STORE_PASS = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(36))
        ConvertTo-SecureString $env:FOODE_STORE_PASS -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $secret
        keytool.exe -genkeypair -alias foode -keystore $key -storetype PKCS12 -keyalg RSA -keysize 3072 -validity 12000 -dname 'CN=Foode Android Release' -storepass:env FOODE_STORE_PASS
        if ($LASTEXITCODE) { throw 'Key generation failed.' }
        keytool.exe -exportcert -alias foode -keystore $key -storepass:env FOODE_STORE_PASS -file $cert
        if ($LASTEXITCODE) { throw 'Certificate export failed.' }
        return
    }
    $password = Get-Content -LiteralPath $secret | ConvertTo-SecureString
    $env:FOODE_STORE_PASS = [Net.NetworkCredential]::new('', $password).Password
    New-Item -ItemType Directory -Force -Path (Split-Path $output) | Out-Null
    & $signer sign --ks $key --ks-key-alias foode --ks-pass env:FOODE_STORE_PASS --v4-signing-enabled false --out $temp $unsigned
    if ($LASTEXITCODE) { throw 'Signing failed.' }
    $report = & $signer verify --verbose --print-certs $temp
    if ($LASTEXITCODE) { throw 'Verification failed.' }
    $report
    $expected = (Get-FileHash -LiteralPath $cert -Algorithm SHA256).Hash
    if ($report -notcontains "Signer #1 certificate SHA-256 digest: $expected") {
        throw 'Unexpected release certificate. Previous APK retained.'
    }
    Move-Item -LiteralPath $temp -Destination $output -Force
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    Remove-Item Env:FOODE_STORE_PASS -ErrorAction SilentlyContinue
}
