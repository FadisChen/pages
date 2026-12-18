// 共用模組：stage.js（投影端筆電）與 operator.js（手機遙控端）都會匯入這份檔案，
// 確保雙方對「配對方式」與「訊息格式」的理解一致，不會各自漂移。
//
// 為什麼需要這個檔案：投影端筆電跟操作手機是兩台不同裝置，純前端網頁沒有辦法讓
// 兩台不同瀏覽器的裝置直接互相發現、對話——需要一個「牽線」機制。這裡用 WebRTC
// （透過 PeerJS 套件簡化 API），PeerJS 的免費公用雲端 broker 只負責「配對／交換連線
// 資訊」這件事本身，一旦兩台裝置的 P2P 連線建立起來，麥克風音訊與控制指令就直接在
// 兩台裝置之間傳送（有自行配置 TURN 時才可中繼），完全不會流經任何
// 我們自己架設的伺服器。
//
// 已知風險：若會場 Wi-Fi 對同網段裝置做「用戶隔離」（很多飯店/場地會這樣設定），
// 純 STUN 可能打不通，需要 TURN 中繼才能連上；PeerJS 雲端預設不保證提供穩定的免費
// TURN。若正式上場前測試發現連不上，需要自備 TURN 服務（例如 Twilio Network
// Traversal Service、metered.ca 等），把憑證加進下面的 ICE_SERVERS 陣列。

import { DEFAULT_SHOW_CONFIG } from "./show-config.js";

const ROOM_PREFIX = "yep-";

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  // 若會場網路需要 TURN 才能打通，在這裡加入：
  // { urls: "turn:your-turn-host:3478", username: "...", credential: "..." },
];

// Compatibility export for older consumers. Runtime pages use the loaded
// config directly, so this is only the built-in fallback.
const SEGMENTS = DEFAULT_SHOW_CONFIG.segments;

// operator → stage 的訊息（走 PeerJS DataConnection）：
//   { type: "ptt", active: true|false }        AudioWorklet 產生的發話起訖
//   { type: "audio", bytes: Uint8Array }      16 kHz mono PCM16 LE，每包最多 640 bytes
//   { type: "segment", id: "lucky_draw" }       切換 Rundown 環節
//   { type: "note", id: "uuid", text: "...", quick?: true }  現場備註／文字訊息（quick：快捷台詞，不列入本場紀錄）
//   { type: "stop" }                            立即停止 Luna 目前這段話
//   { type: "restart" }                         通話失敗結束後，請投影端重新開始
//
// stage → operator 的訊息：
//   { type: "status", state: "idle"|"listening"|"thinking"|"speaking"|"interrupted" }
//   { type: "connection", status: "connected"|"connecting"|"reconnecting"|"failed"|"offline", retryIn?: 毫秒 }
//   { type: "transcript", role: "user"|"model", text: "..." }
//   { type: "turn-complete" }                 清除本輪逐字稿合併狀態
//   { type: "segment-ack", id: "lucky_draw", status: "switching"|"sent"|"failed" }
//   { type: "note-ack", id: "uuid", status: "queued"|"sent"|"playing"|"finished"|"cancelled"|"rejected"|"interrupted"|"unknown" }
// 配對、ping/pong、note-query、play-backup、show-ended 詳見 WEBRTC_COMMUNICATION.md。
//   { type: "notice", text: "..." }             顯示給工作人員的提示
// 音訊與起訖必須使用同一條 reliable:true DataConnection，最後一包 PCM 先於 active:false。
// 不再建立 MediaConnection，也不在投影端重新擷取/取樣遠端 MediaStream。

export const BACKUPS = Object.freeze({ applause: "掌聲鼓勵", wait: "稍候一下", meal: "繼續用餐", draw: "抽獎準備", handover: "真人接手" });

function randomRoomCode() {
  const random = crypto.randomUUID().slice(0, 8);
  return `${ROOM_PREFIX}${random}`;
}

function createPeer(id) {
  if (typeof Peer === "undefined") throw new Error("PeerJS 尚未載入，請確認 index.html 有引入 peerjs script。");
  // eslint-disable-next-line no-undef
  return new Peer(id, { config: { iceServers: ICE_SERVERS }, debug: 1 });
}

export { ROOM_PREFIX, ICE_SERVERS, SEGMENTS, randomRoomCode, createPeer };
