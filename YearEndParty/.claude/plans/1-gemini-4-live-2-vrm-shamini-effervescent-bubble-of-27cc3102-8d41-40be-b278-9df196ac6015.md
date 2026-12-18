# 尾牙主持人：女聲限定、VRM 固定 shamini、修正環節切換重複回應

## Context
1. 設定頁 Voice 選單目前是 30 個舊版名稱，再加上「載入清單」帶出的 2000 多種聲音，男聲女聲都有。要改成只列 gemini-4-live 確實支援的女聲。
2. 角色模型有 6 個選項，要固定為 shamini，不提供選項。
3. 最嚴重的問題：在 operator.html 按下按鈕（環節切換）後，Nami 會連續回應兩次，第二次有時是另一種聲音。

## 重複回應：從程式碼看到的嫌疑（要用 log 確認）
- **(a) 重連後連送兩個觸發回應的 turn**：[live-session.js:183-189](live-session.js#L183-L189)
  - `setupComplete` 時，`sendInitialContext` 先送出環境資訊，帶 `turnComplete:true`。
  - 緊接著 `sendText(pendingSegmentContext)` 又送一個 `turnComplete:true`。
  - 程式以為 `historyConfig.initialHistoryInClientContent` 會讓第一則變成不觸發回應的歷史。那是舊模型的行為。gemini-4-live 的 clientContent 在整個 session 都有效，`turnComplete:true` 一定會觸發或打斷生成。
  - 所以第一次是對環境資訊回應（裡面有英文 ISO 時間，口音或語言可能改變，聽起來像「另一種聲音」），第二次才是對環節提示回應。
  - `startCall` 同樣會讓 Nami 在連上時不請自來地開口。
- **(b) NON_BLOCKING tool 回傳後又開口**：
  - emotion 與 gesture tool 都是 `NON_BLOCKING`。
  - 送出 toolResponse 時沒有指定 `scheduling`，模型收到結果後可能再生成一輪語音。
- **(c) 次要**：舊版名稱 `Aoede` 與 Voices API 的 id（小寫 `aoede`）不一致，可能沒有對到正確的聲音。

**使用者回報**：每次按環節切換都會發生，PTT 測了幾次都沒發生。這指向主因是 (a)；(b) 仍用 log 一併檢查。

**範圍**：聲音與 VRM 的調整同時套用到 stage.html／stage.js 與 index.html／app.js。實測使用 Chrome 中 stage.html 已存的 API key。

## 做法
### 1. 除錯 log（先加，用來確認原因）
- [live-session.js](live-session.js) 加一個 `debugLog`，前綴 `[nami]`，用 `console.debug` 輸出。每行帶 socket 序號與 turn 計數。
- 送出：setup 的 voice、每則 clientContent（前 30 字與 turnComplete 值，含 keepalive）、activityStart/End、toolResponse 的 id。
- 收到：setupComplete、toolCall 的 name 與 id、每輪第一個音訊 chunk 的 mimeType、interrupted、turnComplete、interactionStatus、輸出逐字稿開頭、close 的 code 與 reason。
- WebSocket URL 裡的 key 不寫進 log。
- stage.js 的 `handlePeerData` 與 operator.js 的 `send`，記錄收到與送出的控制訊息 type。
- 先用瀏覽器重現，依 log 判斷是 (a)、(b) 或其他原因，再套用下面的修正。log 保留，方便現場除錯。

### 2. 修正重複回應（依 log 結果套用）
- (a)：環境資訊改用 `turnComplete:false` 送出（不觸發回應）。環節切換時，環節提示是唯一的 `turnComplete:true`。移除 4-live 不適用的 `historyConfig`，並改寫 [live-session.js:188](live-session.js#L188) 的註解。
- (b)：toolResponse 的 functionResponse 加上 `scheduling: "SILENT"`。目前沒送 thinking config，屬於 fast default 模式，可以用 scheduling。實作前先查 Live tools 文件，確認欄位要放在 `response` 裡面還是同一層（`aistudio.google.com/docs/live-api/tools.md`）。改的地方是 [avatar-emotions.js](avatar-emotions.js) 的 `createAvatarToolResponse`。
- 同步更新 [tests/host-regressions.test.mjs](tests/host-regressions.test.mjs) 裡相關的斷言。

### 3. 女聲限定
- 實作時用 Voices API（`GET /v1beta/voices?type=prebuilt`），挑出 `gender` 為 female 的聲音，確認名單。
- [stage.html](stage.html) 的 `<select id="voice">` 只留確認過的女聲，value 用 API 的 id。移除「聲音語言」與「載入清單」欄位。
- [voice-list.js](voice-list.js) 改成只匯出靜態女聲清單與 `ensureVoiceOption` 相關邏輯，或整個移除。[tests/voice-list.test.mjs](tests/voice-list.test.mjs) 跟著改。
- `loadSettings` 與 `applySettings`：已存的聲音不在女聲清單內時，退回預設女聲。否則 `ensureVoiceOption` 會把舊的男聲塞回選單。`DEFAULT_USER_SETTINGS.voice` 與 live-session 的預設值也一起改成清單中的預設。

### 4. VRM 只用 shamini
- [stage.js](stage.js)：`AVATAR_MODELS` 只留 shamini（`mouthIntensity: .45`）。移除 avatarModel 的 select 綁定、`populateAvatarModelSelect`、settings 裡的 `avatarModel` 欄位，以及 collectUI 的項目。
- [stage.html](stage.html)：移除角色模型欄位。
- 清掉因此不再使用的程式碼。

### 3b／4b. index.html／app.js 同步
- 第 3、4 項的改動照同樣模式套用到 [index.html](index.html) 與 [app.js](app.js)（AVATAR_MODELS、settings、voice select）。

### 5. 文件
- [README.md](README.md) 中聲音選擇與角色模型的描述跟著更新。

## 驗證
1. `node --test tests/` 全部通過。
2. 在 `d:/SideProject/pages` 起本機伺服器（`npx http-server` 或 `uvx` 類工具，不用 pip），因為 VRM 放在 `../vrm`。
3. 用瀏覽器開 stage.html 與 operator.html 兩個分頁。operator 需要麥克風：Chrome 可以直接授權，Playwright 用 fake media 參數。
4. 配對、開始對話、點一個環節按鈕：
   - log 中每次點擊只送出一個 `turnComplete:true`，也只收到一輪音訊。
   - 聲音與設定的女聲一致。
   - console 與 network 沒有錯誤。
5. 確認設定頁只剩女聲選項、沒有角色模型欄位，shamini 正常載入。
6. 修正前後的 log 對照寫進回報，說明確認的原因。
