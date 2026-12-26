# 尾牙主持人 Luna — Year End Party Host

使用 PageAsk 的 Luna 動畫與本機 WebP 素材，搭配 Gemini Live API，做成一個給尾牙現場用的虛擬主持人。本輪穩定性修正見下方「穩定性與驗證」；先前的問題診斷及規劃見 [`ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md)。

## 現場使用與開發索引

- [現場操作手冊](./OPERATION_GUIDE.md) · [測試與彩排](./TEST_PLAN.md) · [圖解技術手冊](./nami-handbook.html)
- [通訊規格](./nami-handbook.html#s2) · [活動設定與編輯規劃](./EditorPlan.md)
- ✅ 已實作重連倒數、上下環節、計時提示、手機防休眠請求、設備狀態與 Live 聲音預錄的救場語音。
- 🟡 正式上場仍須在實際網路、音響及兩台裝置上驗收。自動抽獎、背景音樂與獨立編輯器仍在規劃中。

## 三個入口

| 檔案 | 給誰用 | 做什麼 |
| --- | --- | --- |
| `stage.html` | 投影端筆電（接投影機＋會場音響） | 只顯示 Luna Avatar、連線 Gemini Live、播放語音。沒有任何控制項、沒有字幕——投影出去的畫面很乾淨。 |
| `operator.html` | 工作人員手機 | push-to-talk 收音按鈕、Rundown 環節按鈕、救場語音。臨時狀況按住說話對 Luna 下指令。不顯示 Avatar、不連 Gemini、不播放聲音。 |
| `index.html` | 任何一台裝置（單機） | 把上面兩者合併在同一頁，方便一個人在同一台裝置上快速測試 push-to-talk／環節切換的行為，不用配對兩台裝置。 |

正式上場用 `stage.html` + `operator.html` 這一組（見下方「兩機模式」）；開發或彩排前想先確認邏輯對不對，開 `index.html` 最快。

## 啟動方式

角色素材位於 `avatars/luna/`，舞台背景沿用 `../Avatar/washi-enso.png`。請從 **repo 根目錄**（`pages/`）啟動靜態伺服器。

```bash
cd pages
python3 -m http.server 4173
```

然後依用途開對應網址：

- 單機測試：`http://localhost:4173/YearEndParty/index.html`
- 投影端：`http://localhost:4173/YearEndParty/stage.html`
- 遙控端：`http://localhost:4173/YearEndParty/operator.html`

麥克風需要安全來源（`https://` 或 `localhost`），`file://` 直接開啟不會動。

活動內容放在 [`config/show-config.json`](./config/show-config.json)。各環節按鈕實際送出的指令見 [`docs/segment-instructions.md`](./docs/segment-instructions.md)。修改環節名稱、主持人提示文字或 `context` 後，重新整理 stage 與 operator；stage 載入並驗證設定，再把同一份 Rundown 同步給手機。設定檔只包含活動內容，不放 API key、Gemini 連線或 WebRTC 設定。

## 兩機模式（正式上場）

1. **兩台裝置都要能連到同一個可公開存取的網址**——`localhost` 只有同一台機器能開，手機開不到筆電的 `localhost`。建議直接部署到 GitHub Pages（本身是 HTTPS）；本機測試可以用 ngrok 之類的內網穿透工具暫時給一個 HTTPS 網址。
2. 筆電開 `stage.html`，點右上角設定 icon 貼上 Gemini API key（預設僅此分頁，勾選記住才跨分頁保存），按「開始對話」。
3. 畫面會顯示配對用的房號與 QR code。
4. 手機開 `operator.html`（掃 QR code 會自動帶入房號），按「連線」，允許麥克風權限。
5. 配對成功後，`stage.html` 的配對面板會自動收起，只留乾淨的 Avatar 畫面；手機按住「按住說話」收音、放開輪到 Luna 回應，用 Rundown 按鈕切換環節。

兩台裝置之間用 WebRTC（PeerJS 公用訊號伺服器牽線）的同一條有序 data channel 傳送 PCM 音訊與控制指令。手機與單機共用 AudioWorklet 收音，放開後會先送完句尾，再結束回合。更新時須同時重新整理手機與投影端，新舊音訊協定不能混用。

### 手機配對逾時

同一台裝置可連、手機跨裝置連不上，代表訊號伺服器正常但 P2P 打不通。手機配對畫面會顯示雙方的 ICE 候選類型。

1. 投影端控制台按「允許區網直連」後，用手機重新掃碼。Chrome 在頁面沒有麥克風權限時只提供 `.local` 名稱，許多手機與路由器解析不到。只取得權限，不收音。
2. 仍失敗多半是路由器「用戶隔離」或防火牆擋 UDP，需要 TURN 中繼。可用 [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/) 或 [Metered](https://www.metered.ca/tools/openrelay/) 取得網址、帳號、密碼，填在投影端控制台，**重新整理投影端並重新掃碼**。憑證只存在該瀏覽器，不要寫進 repo（repo 公開）。QR code 與點擊連結帶有憑證，畫面上的文字網址與手動輸入房號不帶。PCM 16 kHz 經 TURN 的流量約每小時 115 MB（連續說話時）。

### 投影端救場與設備檢查

救場語音是五句固定台詞，用與現場相同的 `gemini-4-live`、`zephyr` 聲音和主持人設定預錄成靜態 WAV，投影端只播檔案，不呼叫 API。

在 YearEndParty 目錄以 Node.js 24 執行（會呼叫 Gemini Live，可能計費）：

```bash
GEMINI_API_KEY=... node generate-backups.mjs
```

也可用 `node --env-file="D:\secrets\nami.env" generate-backups.mjs`。輸出到 `backup-clips/`；已有檔案會保留（`--overwrite` 重錄）。逐字稿與台詞不一致時不寫檔（`--force` 強制寫入）。逐段試聽後再 commit。改了主持人設定或台詞（`backup-clips.js`）要重錄。

### 現場復原

- 不做配對鎖：資料通道一打開就算連上，最後連上的遙控頁接手，舊頁收到 `replaced` 後停止自動重連。斷線偵測交給 WebRTC 的 close/error，不再用 pong 逾時主動斷線。手機斷線後可取消重試。兩端通訊協定已更新，部署時一起重新整理。

- Gemini 連續失敗結束通話時，手機出現「重新連線 Luna」按鈕（投影端至少要按過一次「開始對話」）。
- 手機可按「停止 Luna」立即喊停；重連時顯示倒數。
- 投影端同一分頁重新整理沿用原房號；手機斷線會自動重連（最多 8 次），按「離線」則停止。重新整理投影端後仍需按一次「開始對話」。

## Live 模型與連線策略（`gemini-4-live`）

模型固定為 `gemini-4-live`（[`host-config.js`](./host-config.js)），走 Bidi WebSocket，手動 VAD（PTT）、表情／動作工具與逐字稿設定沿用。

- **每個環節重新連線**：operator 按下 Rundown 環節按鈕時，stage 以 `GeminiLiveClient.switchSegment()` 乾淨結束目前連線，建立全新 session（不續傳舊對話、重置 resumption handle），連上後先把環境資訊與本場紀錄（進行過的環節、單機頁送過的文字，有長度上限；手動結束對話或重新整理才清空）當成歷史送出，再送該環節的 `context` 讓 Luna 開口。重連期間 PTT 暫停，連上後恢復。環節仍由工作人員手動切換，不依時間表自動切換。提示成功送出才更新目前環節。可在每個環節選填正整數分鐘 `durationMinutes` 及文字 `operatorHint`，兩者只用於手機提示。
- **閒置 keepalive**：Bidi 連線 120 秒沒有任何 client 訊息會被伺服器以 1008 關閉（實測在 02:00 發生）。閒置且超過 55 秒沒送訊息時，送一則不觸發回覆的空 `clientContent`；若仍被閒置關閉，會立即重連且不計入 3 次失敗上限。
- **聲音**：固定 `zephyr`（[`host-config.js`](./host-config.js) 的 `LIVE_VOICE`），設定頁不提供選擇。
- **幕後指令**：system prompt 要求 Luna 把語音／文字指令直接變成對來賓說的主持詞，不回答或確認指令。
- **角色模型**：載入 Luna 的 32 張 WebP，支援 11 種表情。WebGL 負責頭部和呼吸動畫，Canvas 2D 備援保留表情及嘴型。
- **Tool 回覆**：gemini-4-live 每收到一則非 `SILENT` 的 `toolResponse` 就會再講一輪，所以 tool 結果會等該輪 `turnComplete` 後一次回傳，已經講過話時帶 `scheduling: "SILENT"`（與 `response` 同層才有效）。
- **重複回覆移除**（[`duplicate-reply.js`](./duplicate-reply.js)）：Gemini Live 偶爾會把同一段話講兩次，投影端與單機一律自動移除第二次，沒有開關。
  - 比對輸出逐字稿：至少 12 字，且講到第一次的八成才算。多講一個回合時每 12 字容許差 1 字；同一回合內講兩遍必須一字不差，避免誤刪只差一個字的得獎名單。
  - 疑似重複的語音先暫扣，內容一有分歧就立即放行，到回合結束仍相符才丟棄。
  - 按下收音、送出文字或環節提示後的回覆不會和之前的比對，要求再講一次會照常播出。喊停、救場語音期間沒播出的內容，也不會拿來判定重複。
  - 要 Luna 在**同一段回覆裡**把 12 字以上的同一句話剛好講兩次，會被當成重複只留第一次；請分次下指令，或在中間穿插不同的話。講三次以上（例如帶全場喊口號）視為刻意，整段保留。
  - 移除時 console 會出現「重複回覆已移除」。僅以模擬訊息測試，尚未用真實 API 驗證。
- **除錯 log**：DevTools console 以 `[luna` 過濾，可看到每條連線（`s`）、每輪（`t`）的送出與接收事件，不含 API key 與音訊。
- 免費層 API key 的輸入輸出會被 Google 用來改進產品，且尾牙的人名與公司情境會送出；正式場建議使用付費層。

## 浮動視窗（切換分頁時 Avatar 仍浮在最上層）

`stage.html` 右上角設定齒輪旁多一顆浮動視窗圖示按鈕（`documentPictureInPicture`，Chrome/Edge 116+ 才支援，不支援的瀏覽器按鈕不會出現，其餘功能不受影響）。按下後會把整塊 Avatar 畫面（canvas、狀態文字）搬進一個獨立、永遠置頂、可拖曳可縮放的小視窗，用途是尾牙現場要在同一台投影端筆電切到小遊戲、抽獎等其他分頁時，Luna 仍浮在畫面最上層。再按一次會搬回原本位置，動畫不會因此卡住。

使用方式與限制：

- 先在 `stage.html` 分頁按下浮動視窗按鈕（需要使用者點擊才能觸發），小遊戲、抽獎等網頁請**另外開新分頁**顯示，不要直接把 `stage.html` 這個分頁導覽到別的網址——瀏覽器規範是「開啟浮動視窗的那份文件被關閉或導覽走，浮動視窗就會跟著關閉」。
- 連線、播放、狀態機邏輯完全沒有搬動，一樣跑在原本的 `stage.html` 分頁裡；浮動視窗只是把已經在跑的 canvas 重新掛到另一個永遠可見的小視窗，所以配對、Gemini 連線、語音播放都不受影響，切分頁也不會中斷。
- 再按一次按鈕（或直接關掉小視窗）會把畫面搬回原本位置。

## 檔案結構

- `backup-clips.js` 管理固定台詞與音檔載入；`generate-backups.mjs` 預錄音檔。
- `operator-tools.js` 管理手機設備狀態、計時與救場按鈕。
- `host-settings.js` 管理單機與投影端設定、舊金鑰移轉和清除。

```text
YearEndParty/
├── ARCHITECTURE_PLAN.md  目前架構、修復證據、後續 Plan 與驗收方式
├── README.md             本檔案
│
├── avatar-scene.js       單機與投影端共用的 Lip Sync 與狀態機
├── luna-avatar-controller.js  圖片載入、合成與渲染
├── luna-motion.js        動畫網格、表情與嘴型
├── index.html/app.js/styles.css      單機測試模式
├── stage.html/stage.js/stage.css     投影端
├── operator.html/operator.js/operator.css   手機遙控端
├── config/show-config.json 活動主持人設定與 Rundown
├── show-config.js        設定檔驗證、載入與環節查找
├── webrtc-link.js        配對設定與訊息契約
├── host-config.js        模型與系統提示詞
├── avatar-emotions.js    本地表情 tool
├── avatar-gestures.js    本地動作 tool 與 Luna 動作播放器
├── session-context.js     本地 session 環境資訊
├── transcript.js          本地逐字稿正規化
├── live-session.js       Gemini 回合、工具呼叫與重連
├── duplicate-reply.js    重複回覆的比對、暫扣與移除
├── audio-player.js       PCM 播放排程與分析器
├── microphone.js         單機與手機共用的收音生命週期
├── pcm-capture.worklet.js 音訊執行緒上的取樣、PCM 與 PTT 起訖
└── tests/                語音回歸測試與 Edge 瀏覽器檢查
```

## 目前的限制

- 情緒表情（`set_avatar_emotion`）與人物動作（`play_avatar_gesture`）已接上；動作包含 `nod`、`shake_head`、`tilt_head`、`bow`。抽獎、音效、AI 建議換環節等擴充 tool 還沒做。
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

在 repo 根目錄執行 `node --test YearEndParty/tests/*.test.mjs` 驗證音訊與動作時序；`node YearEndParty/tests/browser-smoke.mjs` 使用已安裝的 Edge 與虛擬麥克風檢查收音流程（可用 `YEP_BROWSER` 環境變數指定 Chromium 路徑）。瀏覽器測試會載入單機與投影端的 Luna，檢查 WebGL 與 Canvas 2D、表情、頭部動作和嘴型。測試不呼叫 Gemini，真實辨識、聲線品質與 Luna 動作畫面仍需按 [`ARCHITECTURE_PLAN.md`](./ARCHITECTURE_PLAN.md) 實機驗收。
