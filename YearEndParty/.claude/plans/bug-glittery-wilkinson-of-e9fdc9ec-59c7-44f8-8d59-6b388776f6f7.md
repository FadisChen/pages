# 尾牙代理主持人 Nami：檢視結果與改善計畫

## Context
使用者要求盤點 YearEndParty 專案的 bug、可優化處與可加功能。現況：`gemini-4-live`、每環節重連、手動 PTT、stage/operator 兩機 WebRTC；72 個單元測試全過。以下依「上場風險」排序，實作範圍待使用者勾選。

## A. Bug / 上場風險（建議修）

1. **現場備註可能被默默丟掉**（得獎名單最怕）
   - [stage.js:656](../../stage.js#L656) `note` 在 Gemini 重連中或 `inputActive` 時 `sendText()` 回 false，手機端沒有任何回饋。
   - 修法：stage 回 `{type:"note-ack", ok}`；失敗時若是重連中，暫存到 `pendingNotes`，`gemini.connected` 後補送；operator 顯示「已送出／已排隊／失敗」並在失敗時把文字放回輸入框。

2. **3 次重連失敗就結束整場通話，手機無法救回**
   - [live-session.js:432](../../live-session.js#L432) + [stage.js:618](../../stage.js#L618) `failed` → `abortCall()`；之後只能走到投影筆電按「開始對話」。
   - 修法：operator 新增「重新連線 Nami」按鈕 → 送 `{type:"restart"}`，stage 以既有 `startCall()` 重啟（API key 已存在 stage）。

3. **投影端重新整理後房號改變，手機要重掃 QR**
   - [stage.js:528](../../stage.js#L528) 每次 `randomRoomCode()`。
   - 修法：房號存 `sessionStorage`（同分頁重整沿用，`unavailable-id` 時才換新）；operator 斷線後自動重試連同一房號（指數退避，最多 N 次）。

4. **Keepalive 空白 turn 會累積**
   - [live-session.js:127](../../live-session.js#L127) 每 30 秒送 `turnComplete:false` 的 `" "`；依 gemini-4-live 規格，未完成的 clientContent 會等下一則訊息一起處理，閒置 10 分鐘就堆 20 個空白 user turn 併入下一輪。
   - 修法：只在真正閒置（`!responsePending && !playbackPending`）且距上次送出 ≥30 秒才送；`send()` 時記錄 `lastSentAt`。實測確認不影響回覆品質（console `[nami` 看下一輪）。

## B. 優化

5. **環節重連後 Nami 失憶**：新 session 不知道前面發生什麼（例如前一環節的得獎者、已完成哪些環節）。
   - 修法：stage 記錄 `segmentHistory`（環節名＋該環節收到的備註，截斷長度），`switchSegment()` 時附在 `sessionContext` 後當歷史送出（沿用 `initialHistoryInClientContent`，不觸發回覆）。
6. **app.js / stage.js 約 500 行重複**（EventBus、StateMachine、LipSync、VRMAvatarController）。抽成 `avatar-scene.js` 共用；風險中等、無功能變化，建議另開分支單獨做。
7. **死碼**：`thinking` 欄位已隱藏但仍收集、存檔、傳入 config 卻未使用（且 SILENT scheduling 依賴 MINIMAL 模式，不能開）。可移除。

## C. 建議新增功能

8. **手機「停止 Nami」按鈕**：講錯話時立即停播。stage 收到 `{type:"stop"}` → `audioPlayer.stop()` + 送 `activityStart/activityEnd` 空回合中斷生成（或 `suppressAudio=true` 直到 turnComplete）。
9. **快捷台詞按鈕**：show-config.json 增加 `quickNotes: [{label, text}]`（如「請掌聲鼓勵」「請大家回座」「暖場一下」），operator 一鍵送 note。
10. **得獎名單多行輸入**：note 改 textarea，支援貼上多人名單。
11. **手機顯示目前環節與連線倒數**：重連時顯示「Nami 重新連線中，約 n 秒」，避免現場人員連按。

## 執行順序（使用者已選全部：A、B5、C、B6/B7）
新分支 `feat/yearendparty-live-hardening`，依序各自一個 commit，每步跑完單元測試才進下一步：
1. B6/B7 先做（重構＋清死碼，純搬移不改行為），讓後續改動只需改一處 `avatar-scene.js`。
2. A1–A4（bug 修正＋回歸測試）。
3. B5（segmentHistory）。
4. C8–C11（手機功能）。
5. 文件（README、handbook 訊息表、webrtc-link 註解）隨各步驟同 commit 更新；最後瀏覽器實測。
因 stage.js / operator.js 每步都會動到，不用子代理併行，循序實作避免衝突。

## 關鍵檔案
- [live-session.js](../../live-session.js)：A4、B5（`switchSegment` / `sendInitialContext`）
- [stage.js](../../stage.js)：A1–A3、B5、C8（`handlePeerData`、`PeerLink.start`）
- [operator.js](../../operator.js) / [operator.html](../../operator.html)：A1–A3、C8–C11
- [webrtc-link.js](../../webrtc-link.js)：訊息契約註解同步更新
- [show-config.js](../../show-config.js) / [config/show-config.json](../../config/show-config.json)：C9
- [README.md](../../README.md)、[nami-handbook.html](../../nami-handbook.html) 訊息表：行為變更同 commit 更新

## 驗證
- 單元測試：`node --test YearEndParty/tests/*.test.mjs`；每項新增回歸測試於 [tests/host-regressions.test.mjs](../../tests/host-regressions.test.mjs)（note 排隊補送、keepalive 閒置條件、segmentHistory 帶入 context、restart 指令）。
- 瀏覽器：repo 根目錄 `python -m http.server 4173`，用 playwright-cli 開 stage + operator 兩分頁，走配對 → 環節切換 → 送備註 → 停止 → 重整 stage 後自動重連；檢查 console/network 無錯誤。`node YearEndParty/tests/browser-smoke.mjs` 也須通過。
- 真實 Gemini 對話品質（keepalive、失憶修正）需使用者用 API key 實測。
