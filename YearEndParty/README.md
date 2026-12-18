# 尾牙主持人 Nami — Year End Party Host

與 [`Avatar/`](../Avatar/) 共用 `vrm/` 的角色模型，搭配 Gemini Live API，做成一個給尾牙現場用的虛擬主持人。本輪穩定性修正見下方「穩定性與驗證」；先前的問題診斷及規劃見 [`ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md)，第一版設計紀錄保留於 [`PLAN.md`](./PLAN.md)。

## 現場使用與開發索引

- [現場操作手冊](./OPERATION_GUIDE.md) · [測試與彩排](./TEST_PLAN.md) · [圖解技術手冊](./nami-handbook.html)
- [通訊規格](./nami-handbook.html#s2) · [活動設定與編輯規劃](./EditorPlan.md)
- ✅ 已實作配對鎖、重連倒數、循序備註與收據、上下環節、計時提示、名單預覽、手機防休眠請求、設備狀態與 Gemini TTS 快取播放。
- 🟡 正式上場仍須在實際網路、音響及兩台裝置上驗收。自動抽獎、背景音樂與獨立編輯器仍在規劃中。

## 三個入口

| 檔案 | 給誰用 | 做什麼 |
| --- | --- | --- |
| `stage.html` | 投影端筆電（接投影機＋會場音響） | 只顯示 VRM Avatar、連線 Gemini Live、播放語音。沒有任何控制項、沒有字幕——投影出去的畫面很乾淨。 |
| `operator.html` | 工作人員手機 | push-to-talk 收音按鈕、Rundown 環節按鈕、現場備註。不顯示 Avatar、不連 Gemini、不播放聲音。 |
| `index.html` | 任何一台裝置（單機） | 把上面兩者合併在同一頁，方便一個人在同一台裝置上快速測試 push-to-talk／環節切換的行為，不用配對兩台裝置。 |

正式上場用 `stage.html` + `operator.html` 這一組（見下方「兩機模式」）；開發或彩排前想先確認邏輯對不對，開 `index.html` 最快。

## 啟動方式

這個資料夾**不是獨立可攜的**——`stage.js`／`app.js` 從 `../vrm/` 載入模型。請從 **repo 根目錄**（`pages/`，`vrm/` 與 `YearEndParty/` 的共同上層）起靜態伺服器：

```bash
cd pages
python3 -m http.server 4173
```

然後依用途開對應網址：

- 單機測試：`http://localhost:4173/YearEndParty/index.html`
- 投影端：`http://localhost:4173/YearEndParty/stage.html`
- 遙控端：`http://localhost:4173/YearEndParty/operator.html`

麥克風需要安全來源（`https://` 或 `localhost`），`file://` 直接開啟不會動。

活動內容放在 [`config/show-config.json`](./config/show-config.json)。修改環節名稱、主持人提示文字或 `context` 後，重新整理 stage 與 operator；stage 載入並驗證設定，再把同一份 Rundown 同步給手機。設定檔只包含活動內容，不放 API key、Gemini 連線或 WebRTC 設定。

## 兩機模式（正式上場）

1. **兩台裝置都要能連到同一個可公開存取的網址**——`localhost` 只有同一台機器能開，手機開不到筆電的 `localhost`。建議直接部署到 GitHub Pages（本身是 HTTPS）；本機測試可以用 ngrok 之類的內網穿透工具暫時給一個 HTTPS 網址。
2. 筆電開 `stage.html`，點右上角設定 icon 貼上 Gemini API key（預設僅此分頁，勾選記住才跨分頁保存），按「開始對話」。
3. 畫面會顯示配對用的房號與 QR code。
4. 手機開 `operator.html`（掃 QR code 會自動帶入房號），按「連線」，允許麥克風權限。
5. 配對成功後，`stage.html` 的配對面板會自動收起，只留乾淨的 Avatar 畫面；手機按住「按住說話」收音、放開輪到 Nami 回應，用 Rundown 按鈕切換環節。

兩台裝置之間用 WebRTC（PeerJS 公用訊號伺服器牽線）的同一條有序 data channel 傳送 PCM 音訊與控制指令。手機與單機共用 AudioWorklet 收音，放開後會先送完句尾，再結束回合。更新時須同時重新整理手機與投影端，新舊音訊協定不能混用。會場 Wi-Fi 若限制 P2P，仍可能需要自備 TURN。

### 投影端救場與設備檢查

在控制台選好聲線，按「用 Gemini TTS 產生五段語音」。使用 [Gemini 3.8 Flash TTS](https://aistudio.google.com/docs/speech-generation) 的 Interactions API，依序處理五句固定台灣華語台詞。每次產生可能計費。通話中沿用該場聲線，預設 Aoede。請確認相同聲線受兩種模型支援，逐段試聽並比較節奏與音量。聲線相同也不能保證聽感完全相同。

語音依模型及聲線快取於同源 Cache Storage，載入後由既有 Web Audio 與嘴型管線播放。播放無須再呼叫 API，整站仍需網路啟動。控制台可檢查 VRM、Gemini、流程、音檔數、配對、麥克風與延遲。實際音響輸出需人工試音。

### 取得實體 WAV 檔

專案已附 [Aoede 五段 WAV](./nami-tts-v1/aoede/)，選用預設聲線時可直接試播，不需重新產生。

投影端產生完成後，可從試聽按鈕下方逐一點選「下載 … WAV」，檔案會存到瀏覽器指定的下載位置。快取本身不會在專案資料夾建立檔案。

要直接產生專案內的五個 WAV，請在 YearEndParty 目錄以 Node.js 24 執行 `node generate-backups.mjs aoede`。金鑰從環境變數 `GEMINI_API_KEY` 或 `GOOGLE_API_KEY` 讀取，也可用 `node --env-file="D:\secrets\nami.env" generate-backups.mjs aoede` 指定網站根目錄外的檔案。每個缺少的音檔會呼叫一次 Gemini TTS，可能計費。已有檔案會保留。

預設輸出為 `nami-tts-v1/aoede/` 下的 `applause.wav`、`wait.wav`、`meal.wav`、`draw.wav`、`handover.wav`。要使用其他聲線，請改用投影端的聲線 ID。投影端優先使用瀏覽器快取，缺少時再讀取同聲線的專案音檔。

### 現場復原

- 第一支成功配對的手機在同一分頁保留控制權，換機先按投影端「解除手機配對」。手機斷線後可取消重試。兩端通訊協定已更新，部署時一起重新整理。
- 一般備註和得獎名單依序處理。手機用 ID 查詢狀態，未確認內容不自動重送。緊急停止及救場會取消佇列。

- Gemini 連續失敗結束通話時，手機出現「重新連線 Nami」按鈕（投影端至少要按過一次「開始對話」）。
- 手機可按「停止 Nami」立即喊停；備註欄可多行貼得獎名單；快捷台詞按鈕在 `config/show-config.json` 的 `quickNotes` 設定；重連時顯示倒數。
- 投影端同一分頁重新整理沿用原房號；手機斷線會自動重連（最多 8 次），按「離線」則停止。重新整理投影端後仍需按一次「開始對話」。

## Live 模型與連線策略（`gemini-4-live`）

模型固定為 `gemini-4-live`（[`host-config.js`](./host-config.js)），走 Bidi WebSocket，手動 VAD（PTT）、表情／動作工具與逐字稿設定沿用。

- **每個環節重新連線**：operator 按下 Rundown 環節按鈕時，stage 以 `GeminiLiveClient.switchSegment()` 乾淨結束目前連線，建立全新 session（不續傳舊對話、重置 resumption handle），連上後先把環境資訊與本場紀錄（進行過的環節、送過的備註，有長度上限；手動結束對話或重新整理才清空）當成歷史送出，再送該環節的 `context` 讓 Nami 開口。重連期間 PTT 暫停，連上後恢復。環節仍由工作人員手動切換，不依時間表自動切換。提示成功送出才更新目前環節。可在每個環節選填正整數分鐘 `durationMinutes` 及文字 `operatorHint`，兩者只用於手機提示。
- **閒置 keepalive**：Bidi 連線 120 秒沒有任何 client 訊息會被伺服器以 1008 關閉（實測在 02:00 發生）。閒置且超過 55 秒沒送訊息時，送一則不觸發回覆的空 `clientContent`；若仍被閒置關閉，會立即重連且不計入 3 次失敗上限。
- **聲音選擇**：只提供女聲。預設選單是 13 種 Voices API 標示為 female 的聲音（預設 `aoede`）；「載入清單」用目前填的 API key 呼叫 `GET /v1beta/voices?type=prebuilt`，只列其中的女聲（約 1,100 種），先選語言再挑聲音，下次連線生效。
- **角色模型**：固定使用 `shamini`。
- **Tool 回覆**：gemini-4-live 每收到一則非 `SILENT` 的 `toolResponse` 就會再講一輪，所以 tool 結果會等該輪 `turnComplete` 後一次回傳，已經講過話時帶 `scheduling: "SILENT"`（與 `response` 同層才有效）。
- **除錯 log**：DevTools console 以 `[nami` 過濾，可看到每條連線（`s`）、每輪（`t`）的送出與接收事件，不含 API key 與音訊。
- 免費層 API key 的輸入輸出會被 Google 用來改進產品，且尾牙的人名與公司情境會送出；正式場建議使用付費層。

## 浮動視窗（切換分頁時 Avatar 仍浮在最上層）

`stage.html` 右上角設定齒輪旁多一顆浮動視窗圖示按鈕（`documentPictureInPicture`，Chrome/Edge 116+ 才支援，不支援的瀏覽器按鈕不會出現，其餘功能不受影響）。按下後會把整塊 Avatar 畫面（canvas、狀態文字）搬進一個獨立、永遠置頂、可拖曳可縮放的小視窗，用途是尾牙現場要在同一台投影端筆電切到小遊戲、抽獎等其他分頁時，Nami 仍浮在畫面最上層。再按一次會搬回原本位置，動畫不會因此卡住。

使用方式與限制：

- 先在 `stage.html` 分頁按下浮動視窗按鈕（需要使用者點擊才能觸發），小遊戲、抽獎等網頁請**另外開新分頁**顯示，不要直接把 `stage.html` 這個分頁導覽到別的網址——瀏覽器規範是「開啟浮動視窗的那份文件被關閉或導覽走，浮動視窗就會跟著關閉」。
- 連線、播放、狀態機邏輯完全沒有搬動，一樣跑在原本的 `stage.html` 分頁裡；浮動視窗只是把已經在跑的 canvas 重新掛到另一個永遠可見的小視窗，所以配對、Gemini 連線、語音播放都不受影響，切分頁也不會中斷。
- 再按一次按鈕（或直接關掉小視窗）會把畫面搬回原本位置。

## 檔案結構

- `backup-tts.js` 管理固定台詞、Gemini TTS 請求、快取與解碼。
- `operator-tools.js` 管理手機設備狀態、計時、名單與送出紀錄。
- `host-settings.js` 管理單機與投影端設定、舊金鑰移轉和清除。

```text
YearEndParty/
├── ARCHITECTURE_PLAN.md  目前架構、修復證據、後續 Plan 與驗收方式
├── PLAN.md              第一版設計紀錄
├── README.md             本檔案
│
├── avatar-scene.js       單機與投影端共用的 VRM 舞台、Lip Sync 與狀態機
├── index.html/app.js/styles.css      單機測試模式
├── stage.html/stage.js/stage.css     投影端
├── operator.html/operator.js/operator.css   手機遙控端
├── config/show-config.json 活動主持人設定與 Rundown
├── show-config.js        設定檔驗證、載入與環節查找
├── webrtc-link.js        配對設定與訊息契約
├── host-config.js        模型與系統提示詞
├── avatar-emotions.js    本地表情 tool
├── avatar-gestures.js    本地動作 tool 與 VRM 動作播放器
├── session-context.js     本地 session 環境資訊
├── transcript.js          本地逐字稿正規化
├── live-session.js       Gemini 回合、工具呼叫與重連
├── audio-player.js       PCM 播放排程與分析器
├── microphone.js         單機與手機共用的收音生命週期
├── pcm-capture.worklet.js 音訊執行緒上的取樣、PCM 與 PTT 起訖
└── tests/                語音回歸測試與 Edge 瀏覽器檢查
```

## 目前的限制

- 情緒表情（`set_avatar_emotion`）與人物動作（`play_avatar_gesture`）已接上；動作包含 `nod`、`shake_head`、`wave`、`present`、`tilt_head`、`bow`、`shrug`、`hand_on_chest`、`salute`。抽獎、音效、AI 建議換環節等擴充 tool 還沒做。
- 前端金鑰預設存在 sessionStorage，舊版持久金鑰會移入分頁。可勾選記住或按「清除已儲存金鑰」。已啟動的通話仍持有該金鑰。公開部署仍需另行設計後端憑證管理。
- 沒有在真實的兩台裝置／真實會場網路下測試過 WebRTC 配對，上場前務必實測。

## 穩定性與驗證

已將 Avatar 的模型生命週期及通話清理修正套用到單機與投影端，保留手動 PTT、句尾音訊順序與既有浮動視窗流程：

- 銷毀場景時會使待處理的模型載入失效，並釋放晚到的模型。
- Gemini 最終連線失敗時結束通話、停止播放並重設按鈕；單機同時釋放麥克風。重連期間保留通話，PTT 暫時停用。
- 投影端將失敗狀態傳給手機，手機停止目前 PTT 並停用控制，保留配對與麥克風待命；可在投影端重新開始通話，或在手機按「離線」釋放麥克風。
- 單機在等待麥克風停止完成前，先清理通話狀態，避免舊通話覆蓋新通話。
- 共用麥克風模組會核對啟動代次，取消後較晚完成的 AudioContext 不會覆蓋新啟動。

回歸測試包含上述模型競態、最終失敗、狀態通知、通話重啟，以及退出浮動視窗時保留場景與音訊的邏輯。Edge 測試使用真實 AudioWorklet 與虛擬麥克風，並驗證 Gemini 失敗通知會結束按住中的 PTT、保留配對。Gemini 與配對傳輸為模擬，浮動視窗及模型的實際視覺效果仍需人工驗收。

在 repo 根目錄執行 `node --test YearEndParty/tests/*.test.mjs` 驗證音訊與動作時序；`node YearEndParty/tests/browser-smoke.mjs` 使用已安裝的 Edge 與虛擬麥克風檢查收音流程（可用 `YEP_BROWSER` 環境變數指定 Chromium 路徑）。啟動本地 HTTP server 後，也可用 `YearEndParty/tests/browser-gesture-semantics.js` 的 Playwright callback 檢查 shamini 模型在單機頁與投影舞台頁的動作位置、掌心方向及逐幀出框。測試不呼叫 Gemini，真實辨識、聲線品質與 VRM 動作畫面仍需按 [`ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md) 實機驗收。
