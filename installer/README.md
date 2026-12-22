# Building the Windows installer

`build.ps1` packages the Python server (`src\server`), the web UI (`src\web`), a pinned
`uv.exe` binary and `LICENSE` into a single per-user Inno Setup installer:
`installer\dist\audiobook-setup-<version>.exe`.

## Prerequisites

- Windows 10/11 (x64) with Windows PowerShell 5.1.
- [Inno Setup 6](https://jrsoftware.org/isinfo.php) (6.3 or newer, required for
  `x64compatible`), installed in `%ProgramFiles(x86)%\Inno Setup 6` (or
  `%LOCALAPPDATA%\Programs\Inno Setup 6` / on `PATH`).

## Steps

From the repository root, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File installer\build.ps1
```

The script downloads the pinned [uv](https://github.com/astral-sh/uv) release and stops if its
SHA-256 differs from the one written at the top of `build.ps1`. To move to another uv release, pass
`-UvVersion` and `-UvSha256` (from the release's `uv-x86_64-pc-windows-msvc.zip.sha256`) and
check that `installer\uv-LICENSE.txt` is still its licence.

The version is read automatically from `[project] version` in `src\server\pyproject.toml`.
Staging artifacts are written to `installer\build\` and the compiled installer is written
to `installer\dist\audiobook-setup-<version>.exe`.

## Notes

- The installer installs per-user into `%LOCALAPPDATA%\Programs\audiobook-app` without
  administrator privileges, runs `uv sync` (installing Python 3.12 into `{app}\python`),
  requests elevation once to add the Tailscale-only Windows Firewall rule (the same as
  `src\server\windows\firewall-rule.ps1`, which is for installing by hand), registers Start Menu and Startup shortcuts,
  and launches the tray (`pythonw.exe -m audiobook.tray`).
- When `uv sync` fails, setup says so and does not start the app (a silent setup ends with
  exit code 20 and never asks for the firewall rule); `uv-sync.log` in the install folder has the reason. Running it again is safe.
- The installer is not code-signed, so Windows SmartScreen shows an unknown-publisher
  prompt on first run.
- Voice models are not bundled; the user installs them afterwards from the browser
  control panel, which runs `src\server\windows\setup-tts.ps1`.
