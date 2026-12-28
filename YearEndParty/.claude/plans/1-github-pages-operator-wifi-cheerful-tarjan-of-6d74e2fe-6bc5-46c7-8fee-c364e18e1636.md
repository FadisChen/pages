# YearEndParty：跨裝置連線、救場語音改預錄、移除現場備註

## Context
1. GitHub Pages 上，手機 operator 與筆電 stage 同 Wi-Fi 仍「配對逾時」；同一台設備可連。信令（PeerJS broker）有通，是 WebRTC P2P（ICE）打不通。可能原因：
   - stage 從未取得麥克風權限 → Chrome 把本機 IP 藏成 `xxx.local`（mDNS），Android／部分網路解析不到；
   - 路由器「用戶隔離」或 Windows 防火牆擋 UDP；這種情況只有 TURN 中繼能解。
   `webrtc-link.js` 目前只有兩個 Google STUN，沒有 TURN，也沒有任何失敗診斷。
2. 救場語音用 Gemini TTS（`gemini-3.8-flash-tts`）產生，聲音和 Live 不一致。改成用 **gemini-4-live + zephyr + 現場同一份主持人設定**預錄 WAV，投影端只播靜態檔；設定頁移除聲音選擇，固定 zephyr。
3. 得獎名單播報、現場備註（含快捷台詞）移除。臨時狀況改用「按住說話」對 Luna 下指令；system prompt 要讓 Luna **執行**指令（直接對來賓說），不是回應指令（「好的、收到」）。

## 1. 跨裝置連線（`webrtc-link.js`、`stage.js/html`、`operator.js`）
- **診斷**：operator 配對逾時或 `iceConnectionState` 變 `failed` 時，用 `conn.peerConnection.getStats()` 取出雙方候選類型（host / host(.local) / srflx / relay），toast 顯示例如「P2P 打不通：本機 host+srflx，投影端 host(.local)+srflx，未設定 TURN」。這樣現場可以判斷是 mDNS 還是被隔離。
- **允許區網直連**：stage 配對區加一顆「允許區網直連」按鈕：呼叫 `getUserMedia({audio:true})` 後立刻停止所有 track（不收音），取得權限後 Chrome 就改送真實區網 IP。用 `navigator.permissions.query({name:"microphone"})` 顯示目前狀態，已授權就隱藏按鈕。更新 stage.js 開頭「不呼叫 getUserMedia」的註解。
- **選填 TURN**：stage 設定頁新增 TURN URL／username／credential 三個欄位，存在 localStorage，**不寫進 repo**（repo 是公開的 Pages）。
  - `createPeer(id, extraIceServers)` 把 TURN 併進 `ICE_SERVERS`。
  - stage 產生 QR／網址時，把 TURN 用 base64url 放進 `#turn=`（fragment 不會送到伺服器）；operator 啟動時讀取 hash、存進 sessionStorage 供自動重連使用。只手動輸入房號時不會帶到 TURN，提示文字要寫明。
  - stage 的 peer 在頁面載入時就建立，所以改了 TURN 要提示「重新整理投影端並重新掃碼」。
  - 文件寫上取得 TURN 的方式（Cloudflare Realtime TURN／Metered 免費方案）與流量估算（PCM 16 kHz 約 115 MB/小時）。

## 2. 救場語音改 Live 預錄、固定 zephyr
- `host-config.js` 新增 `LIVE_VOICE = "zephyr"`；`live-session.js` 改用它，不再讀 `config.voice`。
- 刪除 `voice-list.js`、`tests/voice-list.test.mjs`。`host-settings.js` 移除 `toFemaleVoice`／voice 欄位。`stage.html`／`index.html` 移除 Voice、聲音語言、載入清單；`stage.js`／`app.js` 移除 `loadVoiceList`、`ensureVoiceOption`、voice 設定。
- `backup-tts.js` → 改名 `backup-clips.js`：只保留 `LINES` 與 `loadClip(context, id)`。從 `./backup-clips/{id}.wav` fetch 後解碼；移除 `synthesize`、Cache Storage、金鑰參數。
- `stage.html`／`stage.js`：移除「用 Gemini TTS 產生」按鈕、計費說明、下載 WAV 連結、`ttsStatus` 的產生流程，只保留載入狀態（已載入 n/5）、試聽按鈕、停止播放。`refreshBackup` 簡化成載入一次（不再隨聲音變動）。
- `generate-backups.mjs` 改寫成 **Live 錄音腳本**：在 Node 24（內建 WebSocket）直接重用 `GeminiLiveClient` 與 `buildSystemInstruction(show-config 的 host.userSystemPrompt)`，聲音 zephyr。每句台詞開一個新 session，用 `sendText` 下指令：「請直接對現場來賓說出下面這句話，一字不改、不加任何字：…」。收集 `gemini.audio`（24 kHz PCM）到 turn complete 後寫成 WAV。用 output transcription 和原句比對，不一致時警告並不寫檔（可加 `--force` 強制寫入）。已有檔案就跳過（可加 `--overwrite` 覆寫）。
  - 執行方式：`GEMINI_API_KEY=... node generate-backups.mjs`，由**你自己**執行，我不碰金鑰。
- 刪除 `nami-tts-v1/aoede/`（舊 TTS 檔）。在你執行腳本前，救場按鈕會顯示未就緒（0/5），屬預期行為。

## 3. 移除現場備註／快捷台詞／得獎名單，修正指令 prompt
- `operator.html`：移除 `quickGrid`、`noteForm`、得獎名單 `<details>`、`#receipts`。
- `operator.js`／`operator-tools.js`：移除 `buildQuickButtons`、`sendNote`、`deliverNote`、`canSendNote`、`track`／`ack`／`preview`／`records`、`note-query`、`note-ack` 處理；`connected()` 不再補查備註；`reset()` 只清必要狀態。
- `stage.js`：移除 `note`／`note-query` 訊息、`deliverNote`、`ackNote`、`receipts`、`gemini.note` 監聽；`rundown-sync` 不再送 `quickNotes`；`activateSegment` 的 pendingNotes 條件保留（單機頁仍會用）。
- `show-config.js`／`config/show-config.json`：移除 `quickNotes`（normalize 忽略舊欄位、不報錯）。「部門優良員工」「抽獎」的 context 改成「得獎者會由工作人員用語音指令告訴你」。
- `webrtc-link.js` 協定註解移除 note 相關訊息。
- `live-session.js` 的 `sendNote` 佇列保留：單機頁 `app.js` 的文字輸入仍在用，不動。
- **`host-config.js` 的 `REQUIRED_SYSTEM_PROMPT` 重寫**（重點）：
  > 現場來賓聽得到你說的每句話，但聽不到幕後工作人員。工作人員只會用兩種方式跟你溝通：文字的「[環節切換]」提示，以及語音傳來的幕後指令。收到語音指令時，直接把指令內容當成你本來就要主持的內容，面向來賓說出來：不要回答或確認指令（不說「好的」「收到」「沒問題」「了解」），不要複述指令、不要提到工作人員、導播或指令本身。例：指令「請大家掌聲歡迎副總上台」→ 直接說「讓我們用最熱烈的掌聲歡迎副總上台！」；指令「優良員工是王小明」→ 直接恭喜王小明。指令裡的人名、獎項照實唸出，不增不減。只依環節與指令主持，不要自己宣布下一個環節、不要編造得獎名單或抽獎結果。（其餘語氣、長度、emotion 工具規則保留）

## 4. 投影端設定頁跑版一併修正（`stage.html`、`stage.css`）
截圖實測的問題：
- 「在此瀏覽器記住金鑰」checkbox 吃到 `.settings-form input { width:100%; height:37px }`，變成一個大白框，文字被擠到右邊斷行 → 改成 `.settings-form input[type=checkbox]` 例外樣式，label 用 inline-flex、勾選框在左。
- 「清除已儲存金鑰」「解除手機配對」「停止播放」等按鈕樣式不一致（有的是瀏覽器預設樣式）→ 統一成一個 `.secondary-button` class（沿用 `#backupGrid button` 的樣式），移除各別 id 的 CSS。
- 「解除手機配對」放在「開場檢查與救場語音」標題上方，位置錯 → 移到 PAIRING 區塊內（peerBadge 下方）。
- 救場區整理：標題改成「救場語音」，只留狀態行、五顆試聽按鈕、停止播放；`#checks` 開場檢查行保留在該區頂端。
- 隨這次調整移除：Voice、聲音語言／載入清單、TTS 產生按鈕與說明、下載連結、`#backupDownloads`／`#loadVoices`／`.settings-form select` 相關 CSS。
- 新增的 TURN 三個欄位放在 API key 下方，用同一套 `.field-group` 樣式；「允許區網直連」按鈕放在 PAIRING 區，也用 `.secondary-button`。
- 驗證時截圖 1280×900 與 390×844 兩種尺寸，確認沒有溢出或斷行錯誤。

## 5. 環節指令清單（`docs/segment-instructions.md`）
新增一份 md 文件，列出每個環節按鈕按下後 Luna 收到的內容，依改完的 config 產生：
- 共同流程：關掉舊 session → 新 session 的 system instruction（固定規則＋主持人設定）→ 初始情境（時間／時區／位置快照＋先前環節紀錄，「僅供記憶，不要主動複述」）→ 該環節的 `[環節切換]` 文字（觸發 Luna 開口）。
- 每個環節一列：按鈕名稱｜id｜送出的文字。「部門優良員工」「抽獎」改成語音指令版本的文字。
- 附上新版 system prompt 全文，讓你檢查語氣與規則。
- 註明：`config/show-config.json` 是唯一來源；改 config 時同一個 commit 更新這份文件。

## 測試與文件
- `tests/host-regressions.test.mjs`：移除 `voice-list.js` 匯入與兩個 TTS 測試、quickNotes 測試（改成「舊 quickNotes 被忽略」）、note 相關測試。新增：setup 一律帶 `voiceName: "zephyr"`；`loadClip` 讀 `./backup-clips/{id}.wav`；system prompt 包含「不要回答或確認指令」；TURN hash 編碼／解碼來回一致。
- 文件同一個 commit 更新：`README.md`、`OPERATION_GUIDE.md`、`nami-handbook.html`（TTS 段落、現場備註、得獎名單、協定表的 `quickNotes`／note、TURN 與直連說明）。

## 驗證
1. `node --test tests/` 全部通過。
2. 本機起靜態伺服器（`npx serve` 或 `python -m http.server`，用 uv 時跑 `uv run`），用 playwright-cli：
   - stage.html：設定頁沒有聲音選項、沒有 TTS 按鈕；「允許區網直連」按鈕可用；QR 網址在填 TURN 後帶有 `#turn=`；console 沒有錯誤。
   - 另開一個分頁的 operator.html 配對：沒有備註、快捷台詞、得獎名單；按住說話、停止、環節切換可用；console 和 network 都沒有錯誤。
   - 模擬 ICE 失敗（operator 端把 ICE servers 設成無效值、強制 `iceTransportPolicy: "relay"`），確認出現診斷 toast。
3. **未能驗證**：真實手機跨裝置連線（需要你的手機和會場 Wi-Fi）、Live 錄音腳本實際產出（需要你的 API key）、Luna 對語音指令的實際回應。完成後請你：(a) 在 stage 按「允許區網直連」再用手機掃碼；若仍逾時，把診斷 toast 內容告訴我，或改設 TURN；(b) 執行 `node generate-backups.mjs` 後試聽，確認 OK 再 commit WAV。
