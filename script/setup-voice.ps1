# Optional per-user runtime. Run from a source checkout on Windows with 64-bit Python 3.11 or 3.12.
param([string]$Python = "python", [string]$ModelDir)
$ErrorActionPreference = "Stop"
$homeDir = Join-Path $env:LOCALAPPDATA "RedSpace\voice"
$venv = Join-Path $homeDir "venv"
$model = Join-Path $homeDir "model"
$exe = Join-Path $venv "Scripts\python.exe"

function Invoke-VoiceSetup([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Voice setup failed (exit $LASTEXITCODE)." }
}

Invoke-VoiceSetup $Python @("-I", "-m", "venv", $venv)
Invoke-VoiceSetup $exe @("-I", "-m", "pip", "install", "faster-whisper==1.2.1", "sounddevice==0.5.3")
if ($ModelDir) {
    New-Item -Path $model -ItemType Directory -Force | Out-Null
    foreach ($name in @("config.json", "model.bin", "tokenizer.json")) {
        Copy-Item -LiteralPath (Join-Path $ModelDir $name) -Destination $model -Force
    }
    foreach ($name in @("preprocessor_config.json", "vocabulary.json", "vocabulary.txt")) {
        $source = Join-Path $ModelDir $name
        if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $model -Force }
    }
} else {
    $download = 'from faster_whisper.utils import download_model; import sys; download_model(sys.argv[1], output_dir=sys.argv[2])'
    Invoke-VoiceSetup $exe @("-I", "-c", $download, "small", $model)
}
$check = 'import sounddevice,sys; from faster_whisper import WhisperModel; WhisperModel(sys.argv[1], device=sys.argv[2], compute_type=sys.argv[3], local_files_only=True)'
Invoke-VoiceSetup $exe @("-I", "-c", $check, $model, "cpu", "int8")
Write-Host "Local voice is ready. Open a RedSpace desktop session and click the microphone."
