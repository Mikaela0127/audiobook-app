# audiobook-app

[English](README.md) · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

Turn a Chinese novel (TXT, EPUB, DOCX, HTML or Markdown) into a full-cast audiobook on your own GPU machine:
every character gets their own voice, and you listen on your phone.

It is a personal, single-user project: one Windows laptop with an NVIDIA GPU does all
the work, and the phone talks to it directly over [Tailscale](https://tailscale.com).
Book text and audio stay on your own devices, except for the speaker-attribution step,
which sends the text of each chapter to the DeepSeek API, and the optional backup, if you
point it at a folder that syncs to a cloud.

## How it works

1. **Upload** a book from the phone: TXT, EPUB, DOCX, HTML or Markdown. The server
   normalises the text and splits it into chapters. PDF, Kindle and DRM-protected files are
   not supported.
2. **Attribute**: a language model (DeepSeek) reads the chapters in order, builds the
   character list (aliases, gender, age band, a short voice description) and labels who
   speaks every quoted line. The result is a cast file with no book text in it
   ([`docs/cast-format.md`](docs/cast-format.md)).
3. **Audition**: for the narrator and the main characters, the GPU designs three
   candidate voices each: Qwen3-TTS VoiceDesign turns the voice description into a
   reference clip, then IndexTTS-2.5 reads one of the character's own lines with it.
4. **Pick** a voice per character on the phone, or describe the voice you want and get
   three new candidates.
5. **Chapter 1** is rendered with the chosen voices. Listen; if it sounds right, approve.
6. **The rest** of the book is rendered chapter by chapter. While listening you can flag
   a line (wrong speaker, bad take) and that line is redone.

```
phone (web page or Android app) ──HTTPS over Tailscale──> laptop: FastAPI server
                                                            ├─ job queue (SQLite), one GPU job at a time
                                                            ├─ IndexTTS-2.5 worker     (its own env)
                                                            ├─ Qwen3-TTS worker        (its own env)
                                                            └─ attribution: DeepSeek API
```

The two TTS models pin different `transformers` versions, so each runs as a child
process in its own environment, and only one is on the GPU at a time. Rendering can be
paused from the phone when the GPU is needed for something else.

## Layout

| Path | What |
|---|---|
| `src/server/` | Python 3.12 server (FastAPI, uv): API, job queue, attribution, GPU workers, tray icon with a local control panel |
| `src/server/windows/` | Firewall rule and scheduled-task scripts for the laptop |
| `src/web/` | The phone web UI: plain HTML, CSS and JS, served by the server |
| `src/app/` | Android app (Expo, TypeScript) for the same API: background playback with lock-screen controls, offline downloads, QR pairing |
| `docs/cast-format.md` | The `cast/0.1` format for who-speaks-what |
| `examples/fog-harbour.txt` | A short made-up story to try the pipeline with |

The UI comes in Simplified Chinese, Traditional Chinese and English.

## Requirements

- Windows 11 with an NVIDIA GPU with 12 GB of VRAM or more.
- [Tailscale](https://tailscale.com) on the laptop and the phone, with MagicDNS and
  HTTPS certificates enabled for the tailnet.
- [IndexTTS-2.5](https://github.com/index-tts/index-tts) and
  [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) (VoiceDesign model), each installed
  in its own directory with its own `.venv`. They are not part of this repository and
  come under their own licences.
- A DeepSeek API key.
- [uv](https://docs.astral.sh/uv/) for the server.
- For the Android app only: macOS (the build scripts), Node.js 22 or newer, JDK 17 and
  the Android SDK.

## Setup on the laptop

The paths below are the defaults. The server reads three environment variables:
`AUDIOBOOK_TTS_ROOT` (the folder holding both TTS installs, default `%USERPROFILE%\tts`),
`AUDIOBOOK_ROOT` (where books are stored, default `%USERPROFILE%\audiobooks`) and
`AUDIOBOOK_PORT` (default 8443). The firewall script takes the port as `-Port` instead.

1. Install the two TTS models as `%USERPROFILE%\tts\index-tts` and
   `%USERPROFILE%\tts\qwen3-tts`, each with its own `.venv`.
2. Copy `src/server` and `src/web` to `%USERPROFILE%\tts\audiobook-app\server` and
   `...\web`, then in `server\` run `uv sync`.
3. In an elevated PowerShell, allow the port on the Tailscale interface only:
   `powershell -NoProfile -ExecutionPolicy Bypass -File windows\firewall-rule.ps1`
4. At the laptop itself (not over SSH: Windows Credential Manager is not available to
   most SSH sessions), create the access token and store the DeepSeek key:
   ```
   .venv\Scripts\audiobook-token.exe new
   .venv\Scripts\python.exe -m keyring set audiobook-app deepseek-api-key
   ```
5. Start the server in one of two ways, not both (they would compete for the port):
   - **With the tray icon and control panel** (needed for the folder backup below):
     run `.venv\Scripts\pythonw.exe -m audiobook.tray` in `server\`. It starts and watches
     the server. Windows 11 may hide the new icon behind the `^` arrow; if there is none,
     look in `%USERPROFILE%\audiobooks\_server\tray.log`.

     To start it at logon, press Win+R, open `shell:startup` and create a shortcut there to
     `"%USERPROFILE%\tts\audiobook-app\server\.venv\Scripts\pythonw.exe" -m audiobook.tray`.

     If you registered the task before, first run `Stop-ScheduledTask audiobook-server` and
     `Disable-ScheduledTask audiobook-server` in an elevated PowerShell.
   - **As a scheduled task**, without an icon, started at logon:
     ```
     powershell -NoProfile -ExecutionPolicy Bypass -File windows\register-task.ps1
     Start-ScheduledTask audiobook-server
     ```

`audiobook-token.exe new` shows a QR code. Scan it with the phone: it opens
`https://<laptop>.<tailnet>.ts.net:8443/` and pairs the browser.
`.venv\Scripts\audiobook-token.exe show` shows it again later.

## Backing up finished chapters

The control panel (right-click the tray icon, "Open control panel") can copy every finished
chapter as an MP3 into a folder you pick. Choose a folder that Google Drive for desktop,
OneDrive or a NAS client keeps in sync, and the copies reach the cloud without this app
signing in anywhere. It is off until you pick a folder.

- Files are named `Audiobooks/<title> [<id>]/<number> <chapter>.mp3` and play in any player.
- Each copy is checked against the original before it gets its final name.
- A chapter that is rendered again replaces its copy. Deleting a book in the app keeps its
  copies. Copies are one way: the app does not read them back.

## The Android app

The web UI is enough on a phone. The Android app adds background playback with
lock-screen controls and offline downloads. Download the APK from
[Releases](https://github.com/Mikaela0127/audiobook-app/releases) and install it (Android
asks you to allow installs from your browser or file manager). To build it yourself
(on macOS):

1. Copy `src/app/scripts/local.env.example` to `src/app/scripts/local.env` and set the
   Android SDK path; optionally set your own release signing key there.
2. `src/app/scripts/sync.sh` copies the app to a build folder outside the source tree
   (`$APP_BUILD_DIR`); the first time, run `npm install` there. Then
   `src/app/scripts/build-apk.sh` builds a release APK.

Pair the app by scanning the same QR code. It shows the server address and asks before
it sends the token.

## Security model

- The server binds only to the laptop's Tailscale address (inside `100.64.0.0/10`) and
  refuses to start otherwise; it never listens on `0.0.0.0` or the LAN.
- HTTPS with the Tailscale certificate, re-fetched before it expires.
- Tailnet membership is the first gate. A random access token is the second: it is kept
  in Windows Credential Manager on the laptop, and in a cookie (web) or the Android
  keystore (app) on the phone. The pairing QR code carries it in the URL fragment, which
  browsers do not send in requests; the page reads it, checks it with the server and
  then removes it from the address bar.
- Uploads are size-capped and read as text only; book ids and file names are made by the
  server.
- The control panel listens on `127.0.0.1` only and needs a secret made anew at each start.
- The DeepSeek key stays on the laptop and is never sent to the phone or written to logs.
- Model answers are treated as untrusted input: ids, names and labels are checked and
  capped.

## Development

```
cd src/server && uv run pytest
cd src/app && npm install && npm test && npx tsc --noEmit
```

## Status

Working end to end on one laptop and one phone: upload, attribution, voice auditions,
chapter rendering, flagging lines, the folder backup, the web UI and the Android app. Not done: rendering speed work, and anything multi-user.

## Licence

MIT, see [`LICENSE`](LICENSE).
