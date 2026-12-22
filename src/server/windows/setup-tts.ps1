# Install the IndexTTS-2.5 and Qwen3-TTS VoiceDesign environments and model weights
# under $env:AUDIOBOOK_TTS_ROOT (default: $env:USERPROFILE\tts).
#
# Idempotent and safe to rerun after an interrupted install: steps already completed
# are skipped. Progress lines are written to stdout as "[step] ..." (shown live in
# the control panel); on failure "[error] ..." is printed and the script exits 1.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup-tts.ps1
$ErrorActionPreference = "Stop"

# The tested index-tts commit: a new checkout uses exactly this code (its uv.lock pins
# the Python packages). An existing checkout is left as it is.
$IndexTtsCommit = "d9e41aac89fd00b3d71497fddb287b7f24613712"

# The rest of the tested set, read from a working install on 2026-12-22: the model
# revisions on Hugging Face and the package versions. A new install gets exactly these;
# packages and Qwen models installed already are left as they are; the IndexTTS weights
# are always brought to this revision.
$IndexTtsWeightsRevision = "c39ce5ba981572cb187443877ff559dfb246ce63"
$QwenModels = [ordered]@{
    "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign" = "5ecdb67327fd37bb2e042aab12ff7391903235d3"
    "Qwen/Qwen3-TTS-Tokenizer-12Hz"        = "7dd38ad4e9bad454aae9cd937d0cd577604fe229"
}
$NinjaVersion = "1.13.2"
$TorchVersion = "2.11.0"
$QwenConstraints = Join-Path $PSScriptRoot "qwen3-tts-constraints.txt"

# Downloads sys.argv[1] at revision sys.argv[2] into the Hugging Face cache. A download of
# a fixed revision does not say what "main" is, and the model is loaded by name, which
# looks "main" up in the cache: it is set to this revision. Only run when the cache cannot
# be loaded by name, so a "main" already there points at an unfinished download.
$DownloadPinned = @'
import sys
from pathlib import Path
from huggingface_hub import constants, snapshot_download
from huggingface_hub.file_download import repo_folder_name
repo, revision = sys.argv[1:3]
snapshot_download(repo, revision=revision)
ref = Path(constants.HF_HUB_CACHE) / repo_folder_name(repo_id=repo, repo_type='model') / 'refs' / 'main'
ref.parent.mkdir(parents=True, exist_ok=True)
ref.write_text(revision, encoding='utf-8')
snapshot_download(repo, local_files_only=True)
'@

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# Isolate child uv / Python invocations from any activated parent virtual environment.
Remove-Item Env:VIRTUAL_ENV -ErrorAction SilentlyContinue
Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue
Remove-Item Env:PYTHONHOME -ErrorAction SilentlyContinue
$env:HF_HUB_DISABLE_TELEMETRY = "1"

function Write-Step {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Output "[step] $Message"
}

function Resolve-Executable {
    param([Parameter(Mandatory = $true)][string]$FilePath)
    if (Test-Path -LiteralPath $FilePath -PathType Leaf) {
        return (Resolve-Path -LiteralPath $FilePath).ProviderPath
    }
    $cmd = Get-Command -Name $FilePath -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($cmd) {
        return $cmd.Source
    }
    throw "Executable not found: $FilePath"
}

function Invoke-External {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = "",
        [Parameter(Mandatory = $true)][string]$ErrorMessage
    )
    $exe = Resolve-Executable -FilePath $FilePath
    $prevEap = $ErrorActionPreference
    if ($WorkingDirectory) { Push-Location -LiteralPath $WorkingDirectory }
    try {
        $global:LASTEXITCODE = 0
        $ErrorActionPreference = "Continue"
        & $exe @Arguments
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
        if ($WorkingDirectory) { Pop-Location }
    }
    if ($code -ne 0) {
        throw "$ErrorMessage (exit code $code)"
    }
}

function Test-Probe {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        return $false
    }
    $prevEap = $ErrorActionPreference
    try {
        $global:LASTEXITCODE = 0
        $ErrorActionPreference = "Continue"
        $null = & $FilePath @Arguments 2>$null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Get-FreeBytes {
    param([Parameter(Mandatory = $true)][string]$TargetPath)
    $driveRoot = [System.IO.Path]::GetPathRoot($TargetPath)
    if ($driveRoot -match '^[A-Za-z]:\\?$') {
        $driveInfo = New-Object System.IO.DriveInfo($driveRoot)
        if ($driveInfo.IsReady) {
            return [int64]$driveInfo.AvailableFreeSpace
        }
    }
    $probe = $TargetPath
    while ($probe -and -not (Test-Path -LiteralPath $probe)) {
        $probe = Split-Path -Parent $probe
    }
    if ($probe) {
        $psDrive = (Get-Item -LiteralPath $probe).PSDrive
        if ($psDrive -and $null -ne $psDrive.Free) {
            return [int64]$psDrive.Free
        }
    }
    throw "Cannot determine free disk space for $TargetPath"
}

try {
    $rawRoot = if ($env:AUDIOBOOK_TTS_ROOT -and $env:AUDIOBOOK_TTS_ROOT.Trim() -ne "") {
        $env:AUDIOBOOK_TTS_ROOT.Trim()
    } else {
        Join-Path $env:USERPROFILE "tts"
    }
    $ttsRoot = [System.IO.Path]::GetFullPath($rawRoot)
    $indexDir = Join-Path $ttsRoot "index-tts"
    $qwenDir = Join-Path $ttsRoot "qwen3-tts"

    Write-Step "Target TTS folder: $ttsRoot"

    # --- 1. System checks ------------------------------------------------------------

    Write-Step "Checking NVIDIA GPU driver (nvidia-smi)..."
    $nvidiaSmi = $null
    $smiCmd = Get-Command -Name "nvidia-smi" -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($smiCmd) {
        $nvidiaSmi = $smiCmd.Source
    } else {
        foreach ($candidate in @(
            (Join-Path $env:SystemRoot "System32\nvidia-smi.exe"),
            (Join-Path $env:ProgramFiles "NVIDIA Corporation\NVSMI\nvidia-smi.exe")
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                $nvidiaSmi = $candidate
                break
            }
        }
    }
    if (-not $nvidiaSmi) {
        throw "nvidia-smi not found. Install an NVIDIA GPU driver first."
    }
    $prevEap = $ErrorActionPreference
    try {
        $global:LASTEXITCODE = 0
        $ErrorActionPreference = "Continue"
        $smiOutput = @(& $nvidiaSmi -L 2>$null)
        $smiCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($smiCode -ne 0) {
        throw "nvidia-smi failed (exit code $smiCode). Check that the NVIDIA driver is working."
    }
    $gpuLines = @($smiOutput | Where-Object { $_ -match '^GPU\s+\d+:' })
    if ($gpuLines.Count -lt 1) {
        throw "nvidia-smi did not list any NVIDIA GPU."
    }
    Write-Step "Found $($gpuLines[0].Trim())"

    Write-Step "Checking free disk space..."
    $minFreeBytes = 30GB
    $freeBytes = Get-FreeBytes -TargetPath $ttsRoot
    $freeGb = [Math]::Round($freeBytes / 1GB, 1)
    $indexWeightsPath = Join-Path (Join-Path $indexDir "checkpoints") "gpt.pth"
    $qwenPythonProbe = Join-Path (Join-Path (Join-Path $qwenDir ".venv") "Scripts") "python.exe"
    $allWeightsPresent = (Test-Path -LiteralPath $indexWeightsPath -PathType Leaf) -and (
        Test-Probe -FilePath $qwenPythonProbe -Arguments @(
            "-c",
            "from huggingface_hub import snapshot_download; snapshot_download('Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', local_files_only=True); snapshot_download('Qwen/Qwen3-TTS-Tokenizer-12Hz', local_files_only=True)"
        )
    )
    if (-not $allWeightsPresent -and $freeBytes -lt $minFreeBytes) {
        throw "Not enough free disk space for ${ttsRoot}: ${freeGb} GB free, at least 30 GB required."
    }
    Write-Step "Free disk space: ${freeGb} GB"

    Write-Step "Checking uv..."
    $uvCmd = Get-Command -Name "uv" -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($uvCmd) {
        $uvExe = $uvCmd.Source
    } else {
        $bundledUv = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\uv.exe"))
        if (Test-Path -LiteralPath $bundledUv -PathType Leaf) {
            $uvExe = $bundledUv
            $env:Path = "$(Split-Path -Parent $uvExe);$env:Path"
        } else {
            throw "uv not found on PATH or at $bundledUv"
        }
    }
    Invoke-External -FilePath $uvExe -Arguments @("--version") -ErrorMessage "uv failed to run"

    Write-Step "Checking git..."
    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $gitCmd) {
        $wingetCmd = Get-Command -Name "winget" -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (-not $wingetCmd) {
            throw "git is not on PATH and winget is not available; install Git for Windows first."
        }
        Write-Step "Git not found on PATH; installing Git.Git with winget..."
        Invoke-External -FilePath $wingetCmd.Source -Arguments @(
            "install", "--id", "Git.Git", "-e", "--scope", "user", "--silent",
            "--accept-package-agreements", "--accept-source-agreements"
        ) -ErrorMessage "winget failed to install Git.Git"

        $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
        $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
        $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ";"

        $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (-not $gitCmd) {
            foreach ($fallbackGit in @(
                (Join-Path $env:LOCALAPPDATA "Programs\Git\cmd\git.exe"),
                (Join-Path $env:ProgramFiles "Git\cmd\git.exe")
            )) {
                if (Test-Path -LiteralPath $fallbackGit -PathType Leaf) {
                    $env:Path = "$(Split-Path -Parent $fallbackGit);$env:Path"
                    $gitCmd = Get-Command -Name "git" -CommandType Application -ErrorAction SilentlyContinue |
                        Select-Object -First 1
                    break
                }
            }
        }
        if (-not $gitCmd) {
            throw "Git was installed via winget, but git.exe was not found on PATH."
        }
    }
    $gitExe = $gitCmd.Source
    Invoke-External -FilePath $gitExe -Arguments @("--version") -ErrorMessage "git failed to run"

    if (-not (Test-Path -LiteralPath $ttsRoot -PathType Container)) {
        New-Item -ItemType Directory -Path $ttsRoot -Force | Out-Null
    }

    # --- 2. IndexTTS-2.5 -------------------------------------------------------------

    $indexPyproject = Join-Path $indexDir "pyproject.toml"
    if (Test-Path -LiteralPath $indexPyproject -PathType Leaf) {
        Write-Step "index-tts checkout already exists; skipping clone."
    } else {
        if (Test-Path -LiteralPath $indexDir) {
            # Never delete a folder this script did not finish creating: the user may keep
            # files there. Ask them to move it away instead.
            throw "$indexDir exists but is not an index-tts checkout. Move or rename it, then run the setup again."
        }
        # Clone next to the target and rename only after the checkout worked, so an
        # interrupted clone never leaves a half-made index-tts folder behind.
        $partialDir = "$indexDir.partial"
        if (Test-Path -LiteralPath $partialDir) {
            Write-Step "Removing an unfinished earlier clone ($partialDir)..."
            Remove-Item -LiteralPath $partialDir -Recurse -Force
        }
        Write-Step "Cloning index-tts at $IndexTtsCommit..."
        Invoke-External -FilePath $gitExe -Arguments @(
            "clone", "--no-checkout", "--filter=blob:none", "https://github.com/index-tts/index-tts.git", $partialDir
        ) -ErrorMessage "Failed to clone index-tts"
        Invoke-External -FilePath $gitExe -Arguments @("-C", $partialDir, "checkout", "--detach", $IndexTtsCommit) `
            -ErrorMessage "Failed to check out index-tts $IndexTtsCommit"
        Rename-Item -LiteralPath $partialDir -NewName (Split-Path -Leaf $indexDir)
    }

    $indexVenvScripts = Join-Path (Join-Path $indexDir ".venv") "Scripts"
    $indexPython = Join-Path $indexVenvScripts "python.exe"
    $indexNinja = Join-Path $indexVenvScripts "ninja.exe"

    if (Test-Probe -FilePath $indexPython -Arguments @(
        "-c", "import torch, transformers, huggingface_hub, soundfile; assert torch.cuda.is_available()"
    )) {
        Write-Step "index-tts Python environment already synced; skipping uv sync."
    } else {
        Write-Step "Syncing index-tts Python environment (PyTorch CUDA)..."
        Invoke-External -FilePath $uvExe -Arguments @("sync") `
            -WorkingDirectory $indexDir -ErrorMessage "uv sync failed in index-tts"
    }

    if (Test-Path -LiteralPath $indexNinja -PathType Leaf) {
        Write-Step "ninja already installed in index-tts; skipping."
    } else {
        Write-Step "Installing ninja into index-tts .venv..."
        Invoke-External -FilePath $uvExe -Arguments @(
            "pip", "install", "--python", $indexPython, "ninja==$NinjaVersion"
        ) -WorkingDirectory $indexDir -ErrorMessage "Failed to install ninja in index-tts"
    }

    # Always run the download: hf skips finished files and resumes partial ones, so an
    # interrupted earlier run is completed instead of being taken for a full one.
    Write-Step "Downloading IndexTTS-2.5 weights (finished files are skipped)..."
    # --no-sync keeps ninja (installed above via uv pip) inside .venv.
    Invoke-External -FilePath $uvExe -Arguments @(
        "run", "--no-sync", "hf", "download", "IndexTeam/IndexTTS-2.5",
        "--revision", $IndexTtsWeightsRevision, "--local-dir=checkpoints"
    ) -WorkingDirectory $indexDir -ErrorMessage "Failed to download IndexTTS-2.5 weights"
    if (-not (Test-Path -LiteralPath $indexWeightsPath -PathType Leaf)) {
        throw "IndexTTS-2.5 download finished, but $indexWeightsPath is missing."
    }

    # --- 3. Qwen3-TTS VoiceDesign ----------------------------------------------------

    if (-not (Test-Path -LiteralPath $qwenDir -PathType Container)) {
        New-Item -ItemType Directory -Path $qwenDir -Force | Out-Null
    }

    $qwenVenvScripts = Join-Path (Join-Path $qwenDir ".venv") "Scripts"
    $qwenPython = Join-Path $qwenVenvScripts "python.exe"
    $qwenHf = Join-Path $qwenVenvScripts "hf.exe"

    if (Test-Path -LiteralPath $qwenPython -PathType Leaf) {
        Write-Step "qwen3-tts virtual environment already exists; skipping uv venv."
    } else {
        Write-Step "Creating qwen3-tts Python 3.12 virtual environment..."
        Invoke-External -FilePath $uvExe -Arguments @("venv", "--python", "3.12", ".venv") `
            -WorkingDirectory $qwenDir -ErrorMessage "Failed to create qwen3-tts .venv"
    }

    if (Test-Probe -FilePath $qwenPython -Arguments @(
        "-c", "import torch, torchaudio; assert torch.cuda.is_available()"
    )) {
        Write-Step "PyTorch CUDA already installed in qwen3-tts; skipping."
    } else {
        Write-Step "Installing torch and torchaudio (cu128) into qwen3-tts..."
        Invoke-External -FilePath $uvExe -Arguments @(
            "pip", "install", "--python", $qwenPython,
            "torch==$TorchVersion", "torchaudio==$TorchVersion", "--index-url", "https://download.pytorch.org/whl/cu128"
        ) -WorkingDirectory $qwenDir -ErrorMessage "Failed to install PyTorch cu128 in qwen3-tts"
    }

    if ((Test-Path -LiteralPath $qwenHf -PathType Leaf) -and (
        Test-Probe -FilePath $qwenPython -Arguments @("-c", "import qwen_tts, huggingface_hub")
    )) {
        Write-Step "qwen-tts and huggingface-hub already installed; skipping."
    } else {
        Write-Step "Installing qwen-tts and huggingface-hub into qwen3-tts..."
        if (-not (Test-Path -LiteralPath $QwenConstraints -PathType Leaf)) {
            throw "$QwenConstraints is missing; reinstall the app."
        }
        Invoke-External -FilePath $uvExe -Arguments @(
            "pip", "install", "--python", $qwenPython, "-c", $QwenConstraints,
            "qwen-tts", "huggingface-hub"
        ) -WorkingDirectory $qwenDir -ErrorMessage "Failed to install qwen-tts and huggingface-hub"
    }

    foreach ($repoId in $QwenModels.Keys) {
        if (Test-Probe -FilePath $qwenPython -Arguments @(
            "-c",
            "import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1], local_files_only=True)",
            $repoId
        )) {
            Write-Step "$repoId already cached; skipping download."
        } else {
            Write-Step "Downloading $repoId..."
            Invoke-External -FilePath $qwenPython -Arguments @("-c", $DownloadPinned, $repoId, $QwenModels[$repoId]) `
                -WorkingDirectory $qwenDir -ErrorMessage "Failed to download $repoId"
        }
    }

    # --- 4. CUDA smoke tests ---------------------------------------------------------

    Write-Step "Running CUDA smoke test for index-tts..."
    Invoke-External -FilePath $indexPython `
        -Arguments @("-c", "import torch; assert torch.cuda.is_available()") `
        -WorkingDirectory $indexDir `
        -ErrorMessage "CUDA smoke test failed in index-tts"

    Write-Step "Running CUDA smoke test for qwen3-tts..."
    Invoke-External -FilePath $qwenPython `
        -Arguments @("-c", "import torch; assert torch.cuda.is_available()") `
        -WorkingDirectory $qwenDir `
        -ErrorMessage "CUDA smoke test failed in qwen3-tts"

    Write-Step "Voice models are installed and ready."
} catch {
    $errMsg = if ($_.Exception -and $_.Exception.Message) {
        $_.Exception.Message
    } else {
        ($_ | Out-String).Trim()
    }
    Write-Output "[error] $errMsg"
    exit 1
}
