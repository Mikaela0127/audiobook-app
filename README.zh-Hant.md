# audiobook-app

[English](README.md) · [简体中文](README.zh-Hans.md) · [繁體中文](README.zh-Hant.md)

[![點個 Star 支持](https://img.shields.io/badge/%E9%BB%9E%E5%80%8B_Star_%E6%94%AF%E6%8C%81-f0b429?style=for-the-badge&logo=github&logoColor=1f2328)](https://github.com/Mikaela0127/audiobook-app)

[![測試](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/Mikaela0127/audiobook-app/actions/workflows/tests.yml)

在自己的 GPU 電腦上，把中文小說（TXT、EPUB、DOCX、HTML 或 Markdown）製作成多角色配音的有聲書：每個角色都有自己的聲音，用手機即可收聽。

這是一個供個人自用的單使用者專案：由一台配備 NVIDIA GPU 的 Windows 筆電負責所有運算，手機透過 [Tailscale](https://tailscale.com) 直接與它連線。除了角色分析步驟會將各章文字傳送至你選擇的語言模型（預設是 DeepSeek），以及你把選用的備份指向會同步到雲端的資料夾之外，書籍文字與音訊都保留在你自己的裝置上。

<p align="center">
  <img src="docs/images/zh-Hant-library.png" width="31%" alt="手機上的書架">
  <img src="docs/images/zh-Hant-reader.png" width="31%" alt="邊聽邊讀：文字跟著聲音走，每個角色有自己的顏色">
  <img src="docs/images/zh-Hant-voices.png" width="31%" alt="每個角色有三個設計出來的聲音可選">
</p>
<p align="center"><sub>書架、邊聽邊讀、為每個角色選聲音。圖中的書都是虛構的小故事。</sub></p>

**[▶ 試聽片段](docs/media/fog-harbour.mp4?raw=1)**（點擊下載 mp4，24 秒，有聲音）：旁白加三個角色，由本專案用 [`examples/fog-harbour.txt`](examples/fog-harbour.txt) 裡的虛構故事製作。所有聲音都是依文字描述設計出來的，沒有複製任何真人的聲音（[關於這個片段](docs/media/README.md)）。

## 運作方式

1. **上傳**：從手機上傳 TXT、EPUB、DOCX、HTML 或 Markdown 檔案，伺服器會將文字正規化並切分章節。不支援 PDF、Kindle 格式和有 DRM 保護的檔案。
2. **角色分析**：語言模型（預設 DeepSeek，也可以選 OpenAI、Gemini、Claude 或自訂模型）依序閱讀各章，建立角色列表（別名、性別、年齡層、簡短的聲音描述），並標註每處引號內容的說話人。產生的結果是一份不含書籍正文的角色清單檔案（[`docs/cast-format.md`](docs/cast-format.md)）。
3. **產生候選聲音**：GPU 為旁白和主要角色各設計 3 個候選聲音：先由 Qwen3-TTS VoiceDesign 依聲音描述產生參考音訊片段，再由 IndexTTS-2.5 用它朗讀該角色在書中的一句台詞。
4. **選擇聲音**：在手機上為每個角色選定一個聲音，也可以自行描述想要的聲音來產生 3 個新候選。
5. **第一章**：用選好的聲音渲染第一章；試聽後若覺得滿意，即可確認繼續。
6. **其餘章節**：全書其餘部分逐章渲染。收聽時可隨時點選「標記這句」（例如說話人有誤或朗讀效果不佳），該句會單獨重錄。

```
phone (web page or Android app) ──HTTPS over Tailscale──> laptop: FastAPI server
                                                            ├─ job queue (SQLite), one GPU job at a time
                                                            ├─ IndexTTS-2.5 worker     (its own env)
                                                            ├─ Qwen3-TTS worker        (its own env)
                                                            └─ attribution: language-model API
```

兩個 TTS 模型鎖定了不同版本的 `transformers`，因此各自以子行程在獨立環境中執行，且同一時間只有一個模型會佔用 GPU。需要空出 GPU 做其他事時，可以從手機上暫停渲染。

## 目錄結構

| 路徑 | 說明 |
|---|---|
| `src/server/` | Python 3.12 伺服器（FastAPI、uv）：API、工作佇列、角色分析、GPU 工作行程、附本機控制面板的系統匣圖示 |
| `src/server/windows/` | 筆電端使用的防火牆規則與排程工作指令碼 |
| `src/web/` | 手機端網頁介面：純 HTML、CSS 與 JS，由伺服器直接提供 |
| `src/app/` | 使用同一套 API 的 Android 應用程式（Expo、TypeScript）：支援含鎖定畫面控制的背景播放、離線下載、QR 碼配對 |
| `installer/` | 建置 Windows 安裝程式（Inno Setup） |
| `docs/cast-format.md` | 記錄台詞歸屬的 `cast/0.1` 格式說明 |
| `examples/fog-harbour.txt` | 用於試跑整套流程的虛構短篇故事 |

介面提供簡體中文、繁體中文與英文三種語言。

## 環境需求

- Windows 11，配備 12 GB 以上顯示卡記憶體（VRAM）的 NVIDIA GPU。
- 筆電與手機皆已安裝 [Tailscale](https://tailscale.com)，並在 tailnet 中啟用 MagicDNS 與 HTTPS 憑證。
- [IndexTTS-2.5](https://github.com/index-tts/index-tts) 與 [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS)（VoiceDesign 模型），約需 30 GB 磁碟空間，可以在控制面板裡安裝。這兩者不包含在本儲存庫內，各自適用其授權條款。
- DeepSeek（預設）、OpenAI、Gemini 或 Claude 其中一家的 API 金鑰；也可以填寫相容 OpenAI 或 Claude 格式的中轉站或本機模型位址。Gemini 請使用已啟用付費的專案：免費額度會把內容用於改進 Google 的產品，也可能有人工查看。
- [uv](https://docs.astral.sh/uv/)：只有手動安裝伺服器時才需要（安裝程式已內附）。
- 僅建置 Android 應用程式時需要：macOS（用於執行建置指令碼）、Node.js 22 或更新版本、JDK 17 以及 Android SDK。

## 筆電端設定

### 使用安裝程式

1. 在筆電上安裝 Tailscale 並登入，在 tailnet 中啟用 MagicDNS 與 HTTPS 憑證。
2. 從 [Releases](https://github.com/Mikaela0127/audiobook-app/releases) 下載 `audiobook-setup-<版本>.exe` 並執行。它沒有程式碼簽章，Windows SmartScreen 會警告發行者不明；請先用 `Get-FileHash` 核對檔案的 SHA-256 與發布說明中的一致，再按「其他資訊」→「仍要執行」。程式只為目前的使用者安裝，會自動下載 Python 3.12 與伺服器所需的套件，並要求一次系統管理員權限，用來在 Tailscale 網路介面上新增防火牆規則。
3. 瀏覽器會開啟控制面板（之後可在系統匣圖示上按右鍵，選「Open control panel」）。在那裡建立存取權杖、用手機掃描 QR 碼，並安裝語音模型。
4. 其餘操作都在手機上完成：在「我的」裡選擇辨識角色的模型，並新增它的 API 金鑰。每家服務可以存好幾個金鑰，可以命名，隨時切換。

更新時，執行新版本的安裝程式即可，書籍、聲音、金鑰和配對都會保留。如果之前是手動安裝的，請先停止那個伺服器，並刪除它的捷徑或排程工作，否則兩者會搶用同一個連接埠。

### 手動安裝

以下路徑皆為預設值。伺服器會讀取三個環境變數：`AUDIOBOOK_TTS_ROOT`（存放兩個 TTS 安裝目錄的資料夾，預設為 `%USERPROFILE%\tts`）、`AUDIOBOOK_ROOT`（存放書籍的目錄，預設為 `%USERPROFILE%\audiobooks`）與 `AUDIOBOOK_PORT`（預設為 8443）。防火牆指令碼則改以 `-Port` 參數指定連接埠。

1. 將兩個 TTS 模型分別安裝至 `%USERPROFILE%\tts\index-tts` 與 `%USERPROFILE%\tts\qwen3-tts`，各自建立獨立的 `.venv`。
2. 將 `src/server` 與 `src/web` 複製到 `%USERPROFILE%\tts\audiobook-app\server` 與 `...\web`，接著在 `server\` 目錄下執行 `uv sync`。
3. 以系統管理員身分開啟 PowerShell，僅在 Tailscale 網路介面上放行該連接埠：
   `powershell -NoProfile -ExecutionPolicy Bypass -File windows\firewall-rule.ps1`
4. 直接在筆電本機操作（不要透過 SSH：大多數 SSH 工作階段無法存取 Windows 認證管理員），建立存取權杖並儲存 DeepSeek 金鑰（也可以等手機配對後，在「我的」裡選擇模型並新增金鑰）：
   ```
   .venv\Scripts\audiobook-token.exe new
   .venv\Scripts\python.exe -m keyring set audiobook-app deepseek-api-key
   ```
5. 啟動伺服器。以下兩種方式擇一，不要同時使用（會搶用同一個連接埠）：
   - **含系統匣圖示與控制面板**（下文的資料夾備份需要用到）：在 `server\` 下執行 `.venv\Scripts\pythonw.exe -m audiobook.tray`，它會啟動並看顧伺服器。Windows 11 可能會把新圖示收在 `^` 箭頭裡；如果沒有圖示，請查看 `%USERPROFILE%\audiobooks\_server\tray.log`。

     若要在登入時自動啟動，請按 Win+R 開啟 `shell:startup`，在裡面建立捷徑，目標為 `"%USERPROFILE%\tts\audiobook-app\server\.venv\Scripts\pythonw.exe" -m audiobook.tray`。

     如果之前註冊過排程工作，請先在系統管理員 PowerShell 中執行 `Stop-ScheduledTask audiobook-server` 和 `Disable-ScheduledTask audiobook-server`。
   - **排程工作**，沒有圖示，登入時自動啟動：
     ```
     powershell -NoProfile -ExecutionPolicy Bypass -File windows\register-task.ps1
     Start-ScheduledTask audiobook-server
     ```

`audiobook-token.exe new` 會顯示一組 QR 碼。用手機掃描後會開啟 `https://<laptop>.<tailnet>.ts.net:8443/` 並完成瀏覽器配對。之後可執行 `.venv\Scripts\audiobook-token.exe show` 再次顯示。

## 備份已完成的章節

控制面板（在系統匣圖示上按右鍵，選「Open control panel」）可以把每個渲染完成的章節以 MP3 格式複製到你選擇的資料夾。選一個由電腦版 Google Drive、OneDrive 或 NAS 用戶端同步的資料夾，備份就會自動上傳，本應用程式不需要登入任何帳號。選擇資料夾之前，此功能不會啟用。

- 檔名格式為 `Audiobooks/<書名> [<ID>]/<序號> <章節名>.mp3`，任何播放器都能播放。
- 每份副本都會先與原檔核對，再改為正式檔名。
- 重新渲染的章節會取代原本的副本。在應用程式中刪除書籍不會刪除副本。備份是單向的：應用程式不會從中讀回音訊。

## Android 應用程式

在手機上單用網頁介面就已足夠。Android 應用程式額外提供含鎖定畫面控制的背景播放與離線下載功能。可以從 [Releases](https://github.com/Mikaela0127/audiobook-app/releases) 下載 APK 安裝（Android 會要求你允許瀏覽器或檔案管理員安裝應用程式）。自行建置的方式（於 macOS 上）：

1. 將 `src/app/scripts/local.env.example` 複製為 `src/app/scripts/local.env` 並設定 Android SDK 路徑；也可在其中選填你自己的正式版簽章金鑰。
2. 執行 `src/app/scripts/sync.sh` 將應用程式複製到原始碼目錄樹外的建置資料夾（`$APP_BUILD_DIR`）；首次使用時先在該目錄下執行 `npm install`，接著執行 `src/app/scripts/build-apk.sh` 建置正式版 APK。

掃描同一個 QR 碼即可完成應用程式配對。應用程式會先顯示伺服器位址，並在傳送權杖前詢問確認。

## 安全模型

- 伺服器僅綁定筆電的 Tailscale 位址（位於 `100.64.0.0/10` 網段內），否則拒絕啟動；絕不監聽 `0.0.0.0` 或區域網路。
- 使用 Tailscale 憑證提供 HTTPS，並在憑證到期前自動重新取得。
- 同屬一個 tailnet 是第一道關卡，隨機存取權杖是第二道關卡：權杖在筆電上保存於 Windows 認證管理員，在手機上則存於 Cookie（網頁版）或 Android 金鑰庫（應用程式版）。配對 QR 碼會將權杖放在 URL 片段中，瀏覽器發送請求時不會附帶該部分；頁面讀取並向伺服器驗證後，就會將它從網址列移除。
- 上傳檔案有大小上限且僅以純文字讀取；書籍 ID 與檔案名稱皆由伺服器產生。
- 控制面板只監聽 `127.0.0.1`，而且需要每次啟動時重新產生的密鑰才能存取。
- API 金鑰只保存在筆電上（Windows 認證管理員），各家分開存放；自訂模型的金鑰只會送往輸入時對應的位址。在手機上輸入的金鑰會直接送到那裡：不會留在手機上，不會再傳回來，也不會寫入日誌。
- 模型回傳的內容一律視為不可信輸入：ID、名稱與標籤皆會經過檢查與長度限制。

## 開發

每一段都從儲存庫根目錄開始執行。伺服器：

```
cd src/server
uv run pytest
```

網頁：

```
node --test src/web/web.test.mjs
```

Android 應用程式：

```
cd src/app
npm ci
node scripts/gen-strings.mjs ../web/i18n.js ../web/models-i18n.js src/strings.web.json
npm test
npm run typecheck
```

這些測試都不需要 GPU、語音模型或 API 金鑰。每次推送到 `main` 或提交 PR 時，GitHub Actions 會自動執行。

## 目前狀態

單台筆電搭配單支手機的端對端流程已完整可用：上傳、角色分析、候選聲音試聽、章節渲染、標記句子、資料夾備份、網頁介面與 Android 應用程式。尚未實作：渲染速度最佳化，以及任何多使用者功能。

## 授權條款

MIT，詳見 [`LICENSE`](LICENSE)。試聽片段另有[單獨的授權說明](docs/media/README.md#licence-of-the-sample)。
