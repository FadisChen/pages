import { BACKUPS } from "./webrtc-link.js";

const byId = id => document.getElementById(id);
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
  connected() {
    this.wake();
    this.lastPong = Date.now();
    this.ping();
  }
  disconnected() {
    this.lock?.release().catch(() => {});
    this.lock = null;
    this.rtt = undefined;
    for (const button of this.backups.values()) button.disabled = true;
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

}
