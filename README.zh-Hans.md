# audiobook-app

[English](README.md) · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

[![点个 Star 支持](https://img.shields.io/badge/%E7%82%B9%E4%B8%AA_Star_%E6%94%AF%E6%8C%81-f0b429?style=for-the-badge&logo=github&logoColor=1f2328)](https://github.com/Mikaela0127/audiobook-app)

[![测试](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml)

在自己的 GPU 电脑上，把中文小说（TXT、EPUB、DOCX、HTML 或 Markdown）制作成多角色配音的有声书：每个角色都有自己的声音，用手机即可收听。

这是一个面向个人自用的单用户项目：由一台配备 NVIDIA GPU 的 Windows 笔记本完成全部运算，手机通过 [Tailscale](https://tailscale.com) 与它直接通信。除了角色分析步骤会把各章文本发送给你选择的语言模型（默认是 DeepSeek），以及你把可选的备份指向会同步到云端的文件夹之外，小说文本和音频都保留在你自己的设备上。

<p align="center">
  <img src="docs/images/zh-Hans-library.png" width="31%" alt="手机上的书架">
  <img src="docs/images/zh-Hans-reader.png" width="31%" alt="边听边读：文字跟着声音走，每个角色有自己的颜色">
  <img src="docs/images/zh-Hans-voices.png" width="31%" alt="每个角色有三个设计出来的声音可选">
</p>
<p align="center"><sub>书架、边听边读、为每个角色选声音。图中的书都是虚构的小故事。</sub></p>

**[▶ 试听片段](docs/media/fog-harbour.mp4?raw=1)**（点击下载 mp4，24 秒，有声音）：旁白加三个角色，由本项目用 [`examples/fog-harbour.txt`](examples/fog-harbour.txt) 里的虚构故事制作。所有声音都是根据文字描述设计出来的，没有克隆任何真人的声音（[关于这个片段](docs/media/README.md)）。

## 工作原理

1. **上传**：从手机上传 TXT、EPUB、DOCX、HTML 或 Markdown 文件，服务器会对文本做规范化处理并切分章节。不支持 PDF、Kindle 格式和有 DRM 保护的文件。
2. **角色分析**：语言模型（默认 DeepSeek，也可以选 OpenAI、Gemini、Claude 或自定义模型）按顺序阅读各章，建立角色列表（别名、性别、年龄段、简短的声音描述），并标注每处引号内容的说话人。生成的结果是一份不含书籍正文的角色清单文件（[`docs/cast-format.md`](docs/cast-format.md)）。
3. **生成候选声音**：GPU 为旁白和主要角色各设计 3 个候选声音：先由 Qwen3-TTS VoiceDesign 根据声音描述生成参考音频片段，再由 IndexTTS-2.5 用它朗读该角色在书中的一句台词。
4. **选择声音**：在手机上为每个角色选一个声音，或者自行描述想要的声音以生成 3 个新候选。
5. **第一章**：用选好的声音渲染第一章；试听后如果觉得满意，即可确认继续。
6. **其余章节**：全书其余部分逐章渲染。收听时可以随时“标记这句”（如说话人有误或朗读效果不佳），该句会单独重录。

```
phone (web page or Android app) ──HTTPS over Tailscale──> laptop: FastAPI server
                                                            ├─ job queue (SQLite), one GPU job at a time
                                                            ├─ IndexTTS-2.5 worker     (its own env)
                                                            ├─ Qwen3-TTS worker        (its own env)
                                                            └─ attribution: language-model API
```

两个 TTS 模型锁定了不同版本的 `transformers`，因此各自作为子进程在独立环境中运行，且同一时间只有一个模型占用 GPU。需要把 GPU 腾出来做其他事情时，可以在手机上暂停渲染。

## 目录结构

| 路径 | 说明 |
|---|---|
| `src/server/` | Python 3.12 服务器（FastAPI、uv）：API、任务队列、角色分析、GPU 工作进程、带本机控制面板的托盘图标 |
| `src/server/windows/` | 笔记本端使用的防火墙规则与计划任务脚本 |
| `src/web/` | 手机端网页界面：纯 HTML、CSS 和 JS，由服务器直接提供 |
| `src/app/` | 使用同一套 API 的 Android 应用（Expo、TypeScript）：支持带锁屏控制的后台播放、离线下载、二维码配对 |
| `installer/` | 构建 Windows 安装程序（Inno Setup） |
| `docs/cast-format.md` | 记录台词归属的 `cast/0.1` 格式说明 |
| `examples/fog-harbour.txt` | 用于试跑整套流程的虚构短篇故事 |

界面提供简体中文、繁体中文和英文三种语言。

## 环境要求

- Windows 11，配备 12 GB 及以上显存（VRAM）的 NVIDIA GPU。
- 笔记本和手机均安装 [Tailscale](https://tailscale.com)，并在 tailnet 中启用 MagicDNS 和 HTTPS 证书。
- [IndexTTS-2.5](https://github.com/index-tts/index-tts) 和 [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS)（VoiceDesign 模型），约需 30 GB 磁盘空间，可以在控制面板里安装。这两者不包含在本仓库内，各自遵循其许可证。
- DeepSeek（默认）、OpenAI、Gemini 或 Claude 其中一家的 API 密钥；也可以填写兼容 OpenAI 或 Claude 格式的中转站或本地模型地址。Gemini 请使用已启用付费的项目：免费额度会把内容用于改进 Google 的产品，也可能有人工查看。
- [uv](https://docs.astral.sh/uv/)：仅手动安装服务器时需要（安装程序已自带）。
- 仅构建 Android 应用时需要：macOS（用于运行构建脚本）、Node.js 22 或更高版本、JDK 17 以及 Android SDK。

## 笔记本端配置

### 使用安装程序

1. 在笔记本上安装 Tailscale 并登录，在 tailnet 中启用 MagicDNS 和 HTTPS 证书。
2. 从 [Releases](https://github.com/Mikaela0127/audiobook-app/releases) 下载 `audiobook-setup-<版本>.exe` 并运行。它没有代码签名，Windows SmartScreen 会提示发布者未知；请先用 `Get-FileHash` 核对文件的 SHA-256 与发布说明里的一致，再点“更多信息”→“仍要运行”。程序只为当前用户安装，会自动下载 Python 3.12 和服务器所需的包，并请求一次管理员权限，用来在 Tailscale 网络接口上添加防火墙规则。
3. 浏览器会打开控制面板（以后可右键点击托盘图标，选择“Open control panel”）。在那里创建访问令牌、用手机扫描二维码，并安装语音模型。
4. 其余操作都在手机上完成：在“我的”里选择识别角色的模型，并新增它的 API 密钥。每家服务可以保存多个密钥，可以命名，随时切换。

更新时，运行新版本的安装程序即可，书籍、声音、密钥和配对都会保留。如果之前是手动安装的，请先停止那个服务器，并删除它的快捷方式或计划任务，否则两者会争用同一个端口。

### 手动安装

以下路径均为默认值。服务器会读取三个环境变量：`AUDIOBOOK_TTS_ROOT`（存放两个 TTS 安装目录的文件夹，默认为 `%USERPROFILE%\tts`）、`AUDIOBOOK_ROOT`（存放书籍的目录，默认为 `%USERPROFILE%\audiobooks`）和 `AUDIOBOOK_PORT`（默认为 8443）。防火墙脚本则改用 `-Port` 参数接收端口号。

1. 将两个 TTS 模型分别安装到 `%USERPROFILE%\tts\index-tts` 和 `%USERPROFILE%\tts\qwen3-tts`，各自配置独立的 `.venv`。
2. 将 `src/server` 和 `src/web` 复制到 `%USERPROFILE%\tts\audiobook-app\server` 和 `...\web`，然后在 `server\` 下运行 `uv sync`。
3. 以管理员身份打开 PowerShell，仅在 Tailscale 网络接口上放行该端口：
   `powershell -NoProfile -ExecutionPolicy Bypass -File windows\firewall-rule.ps1`
4. 直接在笔记本本机操作（不要通过 SSH：大多数 SSH 会话无法访问 Windows 凭据管理器），创建访问令牌并保存 DeepSeek 密钥（也可以等手机配对后，在“我的”里选择模型并新增密钥）：
   ```
   .venv\Scripts\audiobook-token.exe new
   .venv\Scripts\python.exe -m keyring set audiobook-app deepseek-api-key
   ```
5. 启动服务器。以下两种方式任选其一，不要同时使用（会争用同一个端口）：
   - **带托盘图标和控制面板**（下文的文件夹备份需要用到）：在 `server\` 下运行 `.venv\Scripts\pythonw.exe -m audiobook.tray`，它会启动并看护服务器。Windows 11 可能会把新图标收在 `^` 箭头里；如果没有图标，请查看 `%USERPROFILE%\audiobooks\_server\tray.log`。

     要在登录时自动启动，请按 Win+R 打开 `shell:startup`，在里面创建快捷方式，目标为 `"%USERPROFILE%\tts\audiobook-app\server\.venv\Scripts\pythonw.exe" -m audiobook.tray`。

     如果之前注册过计划任务，请先在管理员 PowerShell 中运行 `Stop-ScheduledTask audiobook-server` 和 `Disable-ScheduledTask audiobook-server`。
   - **计划任务**，没有图标，登录时自动启动：
     ```
     powershell -NoProfile -ExecutionPolicy Bypass -File windows\register-task.ps1
     Start-ScheduledTask audiobook-server
     ```

`audiobook-token.exe new` 会显示一个二维码。用手机扫描即可打开 `https://<laptop>.<tailnet>.ts.net:8443/` 并完成浏览器配对。之后可运行 `.venv\Scripts\audiobook-token.exe show` 再次查看。

## 备份已完成的章节

控制面板（右键点击托盘图标，选择“Open control panel”）可以把每个渲染完成的章节以 MP3 格式复制到你选择的文件夹。选一个由 Google Drive 桌面版、OneDrive 或 NAS 客户端同步的文件夹，备份就会自动上传，本应用不需要登录任何账号。选择文件夹之前，此功能不会启用。

- 文件名格式为 `Audiobooks/<书名> [<ID>]/<序号> <章节名>.mp3`，任何播放器都能播放。
- 每份副本都会先与原文件核对，再改为正式文件名。
- 重新渲染的章节会替换原来的副本。在应用中删除书籍不会删除副本。备份是单向的：应用不会从中读回音频。

## Android 应用

在手机上只用网页界面就已经够用。Android 应用在此基础上增加了带锁屏控制的后台播放和离线下载功能。可以从 [Releases](https://github.com/Mikaela0127/audiobook-app/releases) 下载 APK 安装（Android 会要求你允许浏览器或文件管理器安装应用）。自行构建的方法（在 macOS 上）：

1. 将 `src/app/scripts/local.env.example` 复制为 `src/app/scripts/local.env`，设置 Android SDK 路径；也可在其中选配你自己的发布签名密钥。
2. 运行 `src/app/scripts/sync.sh` 将应用复制到源码树之外的构建目录（`$APP_BUILD_DIR`）；首次构建时先在该目录下运行 `npm install`，然后运行 `src/app/scripts/build-apk.sh` 构建发布版 APK。

扫描同一个二维码即可配对应用。应用会先显示服务器地址，并在发送令牌前征求确认。

## 安全模型

- 服务器仅绑定笔记本的 Tailscale 地址（位于 `100.64.0.0/10` 网段内），否则拒绝启动；绝不监听 `0.0.0.0` 或局域网地址。
- 使用 Tailscale 证书提供 HTTPS，并在证书到期前自动重新获取。
- 加入同一 tailnet 是第一道关卡，随机访问令牌是第二道关卡：令牌在笔记本上存于 Windows 凭据管理器，在手机上存于 Cookie（网页端）或 Android 密钥库（应用端）。配对二维码将令牌放在 URL 片段中，浏览器发起请求时不会发送该部分；页面读取并向服务器验证通过后，会将其从地址栏移除。
- 上传文件限制大小且仅按纯文本读取；书籍 ID 和文件名均由服务器生成。
- 控制面板只监听 `127.0.0.1`，并且需要每次启动时重新生成的密钥才能访问。
- API 密钥仅保存在笔记本上（Windows 凭据管理器），各家分开存放；自定义模型的密钥只会发往输入时对应的地址。在手机上输入的密钥会直接送到那里：不会留在手机上，不会再传回来，也不会写入日志。
- 模型返回的内容一律视为不可信输入：ID、名称和标签都会经过校验与长度限制。

## 开发

每一段都从仓库根目录开始执行。服务器：

```
cd src/server
uv run pytest
```

网页：

```
node --test src/web/web.test.mjs
```

Android 应用：

```
cd src/app
npm ci
node scripts/gen-strings.mjs ../web/i18n.js ../web/models-i18n.js src/strings.web.json
npm test
npm run typecheck
```

这些测试都不需要 GPU、语音模型或 API 密钥。每次推送到 `main` 或提交 PR 时，GitHub Actions 会自动运行。

## 当前状态

单台笔记本配合单部手机的端到端流程已全部跑通：上传、角色分析、候选声音试听、章节渲染、标记句子、文件夹备份、网页界面和 Android 应用。尚未实现：渲染速度优化以及任何多用户功能。

## 许可证

MIT，详见 [`LICENSE`](LICENSE)。试听片段另有[单独的许可说明](docs/media/README.md#licence-of-the-sample)。
