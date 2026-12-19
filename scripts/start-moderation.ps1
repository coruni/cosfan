# Starts the local CPU services in the background. Requires uv on first install.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'Cosfan\moderation'
$python = Join-Path $root 'venv\Scripts\python.exe'
$model = Join-Path $root 'm2model.onnx'
$digest = 'f26a12e393783acb47cd8f6645027b989d4f7aa0712f70d55eb4a1681e5d153a'

if (!(Test-Path -LiteralPath $python)) {
    uv venv --python 3.13 "$root\venv"
    if ($LASTEXITCODE) { throw 'Failed to create the moderation environment.' }
}
if (!(Test-Path -LiteralPath $model)) {
    Invoke-WebRequest -Uri 'https://media.githubusercontent.com/media/HG-ha/nsfwpy/main/model/m2model.onnx' -OutFile "$model.download" -UseBasicParsing
    if ((Get-FileHash -LiteralPath "$model.download").Hash -ne $digest) { throw 'Invalid MobileNetV2 weights.' }
    Move-Item -LiteralPath "$model.download" -Destination $model
}
if ((Get-FileHash -LiteralPath $model).Hash -ne $digest) { throw 'MobileNetV2 checksum mismatch.' }
$env:PYTHONUTF8 = '1'
$env:NSFWPY_ONNX_MODEL = $model
$env:NSFWPY_MODEL_TYPE = 'm2'
$env:NSFWPY_INTRA_THREADS = '1'
$env:NSFWPY_INTER_THREADS = '1'
$env:OMP_NUM_THREADS = '1'
$env:OPENBLAS_NUM_THREADS = '1'
$env:OPENCV_IO_MAX_IMAGE_PIXELS = '40000000'
& $python -c "import importlib.util,sys;sys.exit(int(any(importlib.util.find_spec(m) is None for m in ['nsfwpy','nudenet','fastapi','uvicorn','multipart','PIL','onnxruntime','cv2'])))"
if ($LASTEXITCODE) {
    uv pip install --python $python nsfwpy==0.1.6 nudenet==3.4.2
    if ($LASTEXITCODE) { throw 'Failed to install CPU model dependencies.' }
}
function Start-CosfanModel($port, $arguments) {
    $url = "http://127.0.0.1:$port/health"
    if (!(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
        Start-Process -WindowStyle Hidden -FilePath $python -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -RedirectStandardError "$root\$port.log"
    }
    for ($i = 0; $i -lt 20; $i++) {
        try {
            $result = Invoke-RestMethod $url -TimeoutSec 3
            if ($result.status -eq 'healthy' -and $result.providers -contains 'CPUExecutionProvider') {
                Write-Output "CPU service ready at $url"
                return
            }
        } catch { }
        Start-Sleep -Seconds 1
    }
    throw "Check port $port and $root\$port.log"
}
Start-CosfanModel 8000 '-m uvicorn nsfwpy.api:app --host 127.0.0.1 --port 8000 --workers 1'
Start-CosfanModel 8001 'nudenet-service.py'
