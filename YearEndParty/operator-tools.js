import { BACKUPS } from "./webrtc-link.js";

const byId = id => document.getElementById(id);
const labels = {
  pending: "等待確認", unknown: "未確認，請核對後再決定是否重送", queued: "排隊中",
  sent: "已送至 Gemini", playing: "播放中", finished: "本輪結束",
  interrupted: "已中斷", rejected: "未送出", cancelled: "已取消",
};
const uncertain = new Set(["pending", "queued", "sent", "playing", "unknown"]);

function action(container, label, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.onclick = handler;
  container.append(button);
  return button;
}

export class OperatorTools {
  constructor(app) {
    this.app = app;
    this.records = new Map();
    this.backups = new Map();
    for (const [id, label] of Object.entries(BACKUPS)) {
      const button = action(byId("rescue"), label, () => {
        if (app.dataConn?.open && !app.pttActive) app.dataConn.send({ type: "play-backup", id });
      });
      button.disabled = true;
      this.backups.set(id, button);
    }
    byId("prevSegment").onclick = () => this.move(-1);
    byId("nextSegment").onclick = () => this.move(1);
    byId("preview").onclick = () => this.preview();
    for (const field of ["award", "names"]) byId(field).oninput = () => byId("winners").replaceChildren();
    document.addEventListener("visibilitychange", () => { if (!document.hidden) this.wake(); });
    setInterval(() => this.tick(), 1000);
  }
  async wake() {
    if (!navigator.wakeLock || !this.app.paired || this.lock || document.hidden) return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (!this.app.paired || this.lock) { await lock.release(); return; }
      this.lock = lock;
      lock.onrelease = () => { if (this.lock === lock) this.lock = null; };
    } catch { /* The status line shows when wake lock is unavailable. */ }
  }
  connected(room) {
    if (this.room && this.room !== room) this.reset();
    this.room = room;
    this.wake();
    for (const [id, record] of this.records) {
      if (uncertain.has(record.status)) this.app.dataConn.send({ type: "note-query", id });
    }
    this.lastPong = Date.now();
    this.ping();
  }
  disconnected() {
    this.lock?.release().catch(() => {});
    this.lock = null;
    this.rtt = undefined;
    for (const button of this.backups.values()) button.disabled = true;
    for (const [id, record] of this.records) if (uncertain.has(record.status)) this.ack(id, "unknown");
  }
  ping() {
    const app = this.app;
    const mic = app.mic.stream?.getAudioTracks().some(track => track.readyState === "live" && !track.muted);
    app.dataConn.send({ type: "ping", at: Date.now(), mic, rtt: this.rtt });
    byId("health").textContent = "投影端 " + (this.rtt == null ? "檢測中" : this.rtt + " ms") +
      (mic ? " · 麥克風可用" : " · 請檢查麥克風") + (this.lock ? " · 螢幕常亮" : " · 未防休眠");
  }
  pong(message) {
    this.lastPong = Date.now();
    this.rtt = Math.max(0, this.lastPong - message.at);
    for (const [id, button] of this.backups) button.disabled = !message.backups?.includes(id);
    this.app.backupActive = message.backupActive;
    this.app.updateControls();
  }
  tick() {
    const app = this.app;
    if (!app.paired || !app.dataConn?.open) return;
    if (Date.now() - this.lastPong > 15000) {
      app.teardown("投影端回應逾時。", { retry: true });
      return;
    }
    this.ping();
    this.timing();
  }
  move(direction) {
    const list = this.app.showConfig?.segments || [];
    const next = list[list.findIndex(s => s.id === this.app.currentSegmentId) + direction];
    if (next) this.app.sendSegment(next);
  }
  timing() {
    const app = this.app;
    const list = app.showConfig?.segments || [];
    const index = list.findIndex(s => s.id === app.currentSegmentId);
    const segment = list[index];
    const seconds = Math.max(0, Math.floor((Date.now() - app.segmentStart) / 1000));
    const over = !!segment?.durationMinutes && seconds >= segment.durationMinutes * 60;
    const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    const status = byId("timing");
    status.classList.toggle("over", over);
    status.textContent = [app.switching ? "環節切換中" : "", segment ? time : "",
      segment?.durationMinutes ? (over ? "已超時" : "預定") + segment.durationMinutes + " 分" : "",
      segment?.operatorHint, "下一環節 " + (list[index + 1]?.label || "無")].filter(Boolean).join(" · ");
    byId("prevSegment").disabled = !app.canSwitch() || index < 1;
    byId("nextSegment").disabled = !app.canSwitch() || !list[index + 1];
  }
  reset() {
    this.records.clear();
    byId("records").replaceChildren();
    byId("receipts").hidden = true;
    byId("award").value = byId("names").value = "";
    byId("winners").replaceChildren();
    this.app.ui.noteInput.value = "";
  }
  track(id, text, rows) {
    const line = document.createElement("p");
    byId("records").prepend(line);
    byId("receipts").hidden = false;
    this.records.set(id, { text, line, rows });
    this.ack(id, "pending");
    setTimeout(() => { if (this.records.get(id)?.status === "pending") this.ack(id, "unknown"); }, 5000);
  }
  ack(id, status) {
    const record = this.records.get(id);
    if (!record || !Object.hasOwn(labels, status)) return;
    record.status = status;
    record.line.textContent = labels[status] + " · " + record.text;
    if (["unknown", "rejected", "interrupted", "cancelled"].includes(status)) {
      action(record.line, "複製回輸入框", () => {
        if (!this.app.ui.noteInput.value || confirm("取代目前草稿？")) this.app.ui.noteInput.value = record.text;
      });
    }
    for (const row of record.rows || []) {
      row.status = status;
      row.info.textContent = row.name + " · " + labels[status];
    }
  }
  preview() {
    const award = byId("award").value.trim();
    const names = byId("names").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!award || !names.length) return this.app.showError("請填寫獎項與名單。");
    const box = byId("winners");
    box.textContent = award + " · 共 " + names.length + " 位";
    const rows = names.map(name => {
      const info = document.createElement("span");
      info.textContent = name + " · 尚未送出";
      const row = { name, info };
      const line = document.createElement("div");
      line.append(info);
      action(line, "播報", () => announce([row]));
      box.append(line);
      return row;
    });
    const announce = selected => {
      if (!this.app.canSendNote() || this.app.pttActive) return this.app.showError("請確認連線並結束收音。");
      if (selected.some(row => row.status) && !confirm("包含已操作的姓名，確定重新播報？")) return;
      this.app.deliverNote("請依序逐字播報以下獎項與姓名，不增減名單，括號只提示讀音，不念出。\n" +
        award + "\n" + selected.map(row => row.name).join("\n"), false, selected);
    };
    action(box, "整批播報", () => announce(rows));
  }
}
