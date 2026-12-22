# audiobook-app

[English](README.md) · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

在自己的 GPU 电脑上，把中文小说（TXT、EPUB、DOCX、HTML 或 Markdown）制作成多角色配音的有声书：每个角色都有自己的声音，用手机即可收听。

这是一个面向个人自用的单用户项目：由一台配备 NVIDIA GPU 的 Windows 笔记本完成全部运算，手机通过 [Tailscale](https://tailscale.com) 与它直接通信。除了角色分析步骤会把各章文本发送给 DeepSeek API，以及你把可选的备份指向会同步到云端的文件夹之外，小说文本和音频都保留在你自己的设备上。

## 工作原理

1. **上传**：从手机上传 TXT、EPUB、DOCX、HTML 或 Markdown 文件，服务器会对文本做规范化处理并切分章节。不支持 PDF、Kindle 格式和有 DRM 保护的文件。
2. **角色分析**：语言模型（DeepSeek）按顺序阅读各章，建立角色列表（别名、性别、年龄段、简短的声音描述），并标注每处引号内容的说话人。生成的结果是一份不含书籍正文的角色清单文件（[`docs/cast-format.md`](docs/cast-format.md)）。
3. **生成候选声音**：GPU 为旁白和主要角色各设计 3 个候选声音：先由 Qwen3-TTS VoiceDesign 根据声音描述生成参考音频片段，再由 IndexTTS-2.5 用它朗读该角色在书中的一句台词。
4. **选择声音**：在手机上为每个角色选一个声音，或者自行描述想要的声音以生成 3 个新候选。
5. **第一章**：用选好的声音渲染第一章；试听后如果觉得满意，即可确认继续。
6. **其余章节**：全书其余部分逐章渲染。收听时可以随时“标记这句”（如说话人有误或朗读效果不佳），该句会单独重录。

```
phone (web page or Android app) ──HTTPS over Tailscale──> laptop: FastAPI server
                                                            ├─ job queue (SQLite), one GPU job at a time
                                                            ├─ IndexTTS-2.5 worker     (its own env)
                                                            ├─ Qwen3-TTS worker        (its own env)
                                                            └─ attribution: DeepSeek API
```

两个 TTS 模型锁定了不同版本的 `transformers`，因此各自作为子进程在独立环境中运行，且同一时间只有一个模型占用 GPU。需要把 GPU 腾出来做其他事情时，可以在手机上暂停渲染。

## 目录结构

| 路径 | 说明 |
|---|---|
| `src/server/` | Python 3.12 服务器（FastAPI、uv）：API、任务队列、角色分析、GPU 工作进程、带本机控制面板的托盘图标 |
| `src/server/windows/` | 笔记本端使用的防火墙规则与计划任务脚本 |
| `src/web/` | 手机端网页界面：纯 HTML、CSS 和 JS，由服务器直接提供 |
| `src/app/` | 使用同一套 API 的 Android 应用（Expo、TypeScript）：支持带锁屏控制的后台播放、离线下载、二维码配对 |
| `docs/cast-format.md` | 记录台词归属的 `cast/0.1` 格式说明 |
| `examples/fog-harbour.txt` | 用于试跑整套流程的虚构短篇故事 |

界面提供简体中文、繁体中文和英文三种语言。

## 环境要求

- Windows 11，配备 12 GB 及以上显存（VRAM）的 NVIDIA GPU。
- 笔记本和手机均安装 [Tailscale](https://tailscale.com)，并在 tailnet 中启用 MagicDNS 和 HTTPS 证书。
- [IndexTTS-2.5](https://github.com/index-tts/index-tts) 和 [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS)（VoiceDesign 模型），分别安装在各自独立的目录中，并配有各自的 `.venv`。这两者不包含在本仓库内，各自遵循其许可证。
- DeepSeek API 密钥。
- 服务器端需安装 [uv](https://docs.astral.sh/uv/)。
- 仅构建 Android 应用时需要：macOS（用于运行构建脚本）、Node.js 22 或更高版本、JDK 17 以及 Android SDK。

## 笔记本端配置

以下路径均为默认值。服务器会读取三个环境变量：`AUDIOBOOK_TTS_ROOT`（存放两个 TTS 安装目录的文件夹，默认为 `%USERPROFILE%\tts`）、`AUDIOBOOK_ROOT`（存放书籍的目录，默认为 `%USERPROFILE%\audiobooks`）和 `AUDIOBOOK_PORT`（默认为 8443）。防火墙脚本则改用 `-Port` 参数接收端口号。

1. 将两个 TTS 模型分别安装到 `%USERPROFILE%\tts\index-tts` 和 `%USERPROFILE%\tts\qwen3-tts`，各自配置独立的 `.venv`。
2. 将 `src/server` 和 `src/web` 复制到 `%USERPROFILE%\tts\audiobook-app\server` 和 `...\web`，然后在 `server\` 下运行 `uv sync`。
3. 以管理员身份打开 PowerShell，仅在 Tailscale 网络接口上放行该端口：
   `powershell -NoProfile -ExecutionPolicy Bypass -File windows\firewall-rule.ps1`
4. 直接在笔记本本机操作（不要通过 SSH：大多数 SSH 会话无法访问 Windows 凭据管理器），创建访问令牌并保存 DeepSeek 密钥：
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
- DeepSeek 密钥仅保存在笔记本上，绝不会发送到手机或写入日志。
- 模型返回的内容一律视为不可信输入：ID、名称和标签都会经过校验与长度限制。

## 开发

```
cd src/server && uv run pytest
cd src/app && npm install && npm test && npx tsc --noEmit
```

## 当前状态

单台笔记本配合单部手机的端到端流程已全部跑通：上传、角色分析、候选声音试听、章节渲染、标记句子、文件夹备份、网页界面和 Android 应用。尚未实现：渲染速度优化以及任何多用户功能。

## 许可证

MIT，详见 [`LICENSE`](LICENSE)。
