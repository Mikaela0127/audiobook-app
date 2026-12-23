# audiobook-app

[English](README.md) · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

[![Star this project](https://img.shields.io/badge/Star_this_project-f0b429?style=for-the-badge&logo=github&logoColor=1f2328)](https://github.com/Mikaela0127/audiobook-app)

[![Tests](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml)

Turn a Chinese novel (TXT, EPUB, DOCX, HTML or Markdown) into a full-cast audiobook on your own GPU machine:
every character gets their own voice, and you listen on your phone.

It is a personal, single-user project: one Windows laptop with an NVIDIA GPU does all
the work, and the phone talks to it directly over [Tailscale](https://tailscale.com).
Book text and audio stay on your own devices, except for the speaker-attribution step,
which sends the text of each chapter to the language model you choose (DeepSeek by default), and the optional backup, if you
point it at a folder that syncs to a cloud.

<p align="center">
  <img src="docs/images/en-library.png" width="31%" alt="The library on the phone">
  <img src="docs/images/en-reader.png" width="31%" alt="Listening: the text follows the voice, each character in their own colour">
  <img src="docs/images/en-voices.png" width="31%" alt="Three designed voices to choose from for each character">
</p>
<p align="center"><sub>The library, reading along while listening, and choosing a voice per character. The books are made-up stories.</sub></p>

**[▶ Listen to a sample](docs/media/fog-harbour.mp4?raw=1)** (mp4 download, 24 s, with sound): a narrator and three characters, made by this project from
the made-up story in [`examples/fog-harbour.txt`](examples/fog-harbour.txt). Every voice was designed from a text description; no real person was
cloned ([about the sample](docs/media/README.md)).

## How it works

1. **Upload** a book from the phone: TXT, EPUB, DOCX, HTML or Markdown. The server
   normalises the text and splits it into chapters. PDF, Kindle and DRM-protected files are
   not supported.
2. **Attribute**: a language model (DeepSeek by default; OpenAI, Gemini, Claude or a model of your own can be chosen) reads the chapters in order, builds the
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
                                                            └─ attribution: language-model API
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
| `installer/` | Builds the Windows setup program (Inno Setup) |
| `docs/cast-format.md` | The `cast/0.1` format for who-speaks-what |
| `examples/fog-harbour.txt` | A short made-up story to try the pipeline with |

The UI comes in Simplified Chinese, Traditional Chinese and English.

## Requirements

- Windows 11 with an NVIDIA GPU with 12 GB of VRAM or more.
- [Tailscale](https://tailscale.com) on the laptop and the phone, with MagicDNS and
  HTTPS certificates enabled for the tailnet.
- [IndexTTS-2.5](https://github.com/index-tts/index-tts) and
  [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) (VoiceDesign model), about 30 GB of disk
  space. The control panel can install them. They are not part of this repository and
  come under their own licences.
- An API key for one of DeepSeek (the default), OpenAI, Gemini or Claude, or the address of a relay or a
  local model that speaks the OpenAI or the Claude format. For Gemini use a project with
  billing: on the free tier Google uses the text to improve its products and people may read it.
- [uv](https://docs.astral.sh/uv/), only to install the server by hand (the setup program brings it).
- For the Android app only: macOS (the build scripts), Node.js 22 or newer, JDK 17 and
  the Android SDK.

## Setup on the laptop

### With the setup program

1. Install Tailscale on the laptop, sign in, and turn on MagicDNS and HTTPS certificates for the tailnet.
2. Download `audiobook-setup-<version>.exe` from [Releases](https://github.com/Mikaela0127/audiobook-app/releases) and run
   it. It is not code-signed, so Windows SmartScreen warns about an unknown publisher; compare the
   file's SHA-256 with the one in the release notes (`Get-FileHash`), then choose "More info",
   "Run anyway". It installs for your user only, fetches Python 3.12 and the server's packages, and asks once for
   administrator rights, for the firewall rule on the Tailscale interface.
3. The control panel opens in the browser (later: right-click the tray icon, "Open control panel").
   Create the access token there, scan the QR code with the phone, and install the voice models.
4. Everything else is done on the phone: under Me, choose the model that finds who speaks and add its API key.
   You can keep several keys per service, name them and switch between them.

To update, run the setup program of the new version. Books, voices, keys and the pairing stay.
If you installed by hand before, first end that server and remove its shortcut or scheduled task: both would want the same port.

### By hand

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
   most SSH sessions), create the access token and store the DeepSeek key
   (or, once the phone is paired, choose a model and add its key under Me):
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
- The API keys are kept only on the laptop (Windows Credential Manager), each for its own service; a key for your own model goes only to the address it was entered for. One typed on the phone goes
  straight there: it is not kept on the phone, never sent back and never written to logs.
- Model answers are treated as untrusted input: ids, names and labels are checked and
  capped.

## Development

Each block starts in the repository root. The server:

```
cd src/server
uv run pytest
```

The web page:

```
node --test src/web/web.test.mjs
```

The Android app:

```
cd src/app
npm ci
node scripts/gen-strings.mjs ../web/i18n.js ../web/models-i18n.js src/strings.web.json
npm test
npm run typecheck
```

None of these need a GPU, the voice models or an API key. GitHub Actions runs them on every push to `main` and on pull requests.

## Status

Working end to end on one laptop and one phone: upload, attribution, voice auditions,
chapter rendering, flagging lines, the folder backup, the web UI and the Android app. Not done: rendering speed work, and anything multi-user.

## Licence

MIT, see [`LICENSE`](LICENSE). The audio sample has [its own terms](docs/media/README.md#licence-of-the-sample).
