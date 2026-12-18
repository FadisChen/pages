import { OperatorTools } from "./operator-tools.js";
import { createPeer } from "./webrtc-link.js";
import { MicrophoneInput } from "./microphone.js";
import { mergePartial, normalizeTranscript } from "./transcript.js";
import { normalizeShowConfig } from "./show-config.js";

// operator.js — 手機遙控端：負責 push-to-talk 收音與 Rundown 控制。
// 不渲染 Luna、不連 Gemini、不播放聲音——所有這些都在投影端（stage.html）處理。
// PCM 與 PTT 起訖共用一條 reliable/ordered data channel，避免控制指令超越句尾音訊。

(function () {
  "use strict";

  const STATE_LABELS = Object.freeze({ idle: "待機中", listening: "聆聽中", thinking: "思考中", speaking: "主持中", interrupted: "被打斷" });
  const MAX_RETRIES = 8;
  const CONNECTION_LABELS = Object.freeze({ connected: "Gemini 已連線", connecting: "Gemini 連線中…", reconnecting: "Gemini 重新連線中…", failed: "Gemini 連線失敗", offline: "Gemini 尚未連線" });

  class OperatorApp {
    constructor() {
      this.ui = collectUI();
      this.peer = null;
      this.dataConn = null;
      this.showConfig = null;
      this.geminiStatus = "offline";
      this.connectToken = 0;
      this.reconnectRoom = ""; // 配對成功過的房號；非主動離線時自動重連
      this.retries = 0;
      this.retryTimer = null;
      this.countdownTimer = null;
      this.mic = new MicrophoneInput(null, { emit: (type, data) => {
        if (type === "audio.input-level") this.ui.levelBar.style.width = `${Math.round(data.level * 100)}%`;
      } });
      this.pttActive = false;
      this.currentSegmentId = "";
      this.partial = { user: "", model: "" };
      this.tools = new OperatorTools(this);
      this.cancelRetry = document.getElementById("cancelRetry");
      this.cancelRetry.onclick = () => this.teardown("已取消連線。");
      this.buildSegmentButtons([]);
      this.bindEvents();
      this.prefillRoomCode();
      this.setConnected(false);
    }
    prefillRoomCode() {
      const params = new URLSearchParams(location.search);
      const room = params.get("room");
      if (room) this.ui.roomInput.value = room;
    }
    buildSegmentButtons(segments) {
      const container = this.ui.segmentGrid;
      container.innerHTML = "";
      for (const segment of segments) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "segment-button";
        button.textContent = segment.label;
        button.dataset.segment = segment.id;
        button.disabled = true;
        button.addEventListener("click", () => this.sendSegment(segment));
        container.append(button);
      }
    }
    buildQuickButtons(notes) {
      this.ui.quickGrid.innerHTML = "";
      for (const note of notes) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quick-button";
        button.textContent = note.label;
        button.disabled = true;
        button.addEventListener("click", () => this.deliverNote(note.text, true));
        this.ui.quickGrid.append(button);
      }
    }
    showConnection(status, retryIn) {
      clearInterval(this.countdownTimer);
      this.ui.connectionLabel.textContent = CONNECTION_LABELS[status] || status;
      if (status !== "reconnecting" || !retryIn) return;
      let seconds = Math.ceil(retryIn / 1000);
      const render = () => { this.ui.connectionLabel.textContent = seconds > 0 ? `Gemini 重新連線中，約 ${seconds} 秒` : CONNECTION_LABELS.reconnecting; };
      render();
      this.countdownTimer = setInterval(() => { seconds -= 1; render(); if (seconds <= 0) clearInterval(this.countdownTimer); }, 1000);
    }
    bindEvents() {
      this.ui.connectForm.addEventListener("submit", (event) => { event.preventDefault(); this.retries = 0; this.connect(); });
      this.ui.restartButton.addEventListener("click", () => { if (this.dataConn?.open) this.dataConn.send({ type: "restart" }); });
      this.ui.disconnectButton.addEventListener("click", () => this.teardown("已離線，隨時可以重新連線。"));
      this.ui.stopButton.addEventListener("click", () => { if (this.dataConn?.open) this.dataConn.send({ type: "stop" }); });
      this.ui.noteForm.addEventListener("submit", (event) => { event.preventDefault(); this.sendNote(); });
      this.bindPtt();
      window.addEventListener("blur", () => this.stopPtt());
      document.addEventListener("visibilitychange", () => { if (document.hidden) this.stopPtt(); });
      window.addEventListener("pagehide", () => this.teardown(""));
    }
    bindPtt() {
      const button = this.ui.pttButton;
      const down = (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.preventDefault();
        try { button.setPointerCapture(event.pointerId); } catch (_) { /* capture is optional */ }
        this.startPtt();
      };
      const up = (event) => { try { button.releasePointerCapture(event.pointerId); } catch (_) {} this.stopPtt(); };
      button.addEventListener("pointerdown", down, { passive: false });
      button.addEventListener("pointerup", up);
      button.addEventListener("pointercancel", up);
      button.addEventListener("lostpointercapture", up);
      button.addEventListener("contextmenu", (event) => event.preventDefault());
    }
    async connect() {
      const roomCode = this.ui.roomInput.value.trim();
      if (!roomCode) { this.showError("請輸入投影端顯示的房號。"); return; }
      this.cancelRetry.hidden = false;
      this.ui.connectButton.disabled = true;
      this.ui.connectButton.textContent = "連線中…";
      clearTimeout(this.retryTimer);
      if (roomCode !== this.reconnectRoom) this.reconnectRoom = "";
      const token = ++this.connectToken;
      try {
        // 自動重連沿用同一支麥克風管線（手機沒有手勢時無法重建），所以這裡不綁 token。
        await this.mic.start((message) => {
          if (!this.dataConn?.open) return;
          // Bound transport backlog: do not deliver seconds-old partial instructions after a stall.
          if (this.dataConn.bufferSize > 50 || this.dataConn.dataChannel?.bufferedAmount > 64000) {
            this.teardown("網路傳送壅塞，重新連線後請重說這一段。", { retry: true });
            return;
          }
          this.dataConn.send(message);
        });
        if (token !== this.connectToken) return;
        this.pairTimer = setTimeout(() => {
          if (token === this.connectToken && !this.paired) this.teardown("配對逾時，請確認兩端網路與版本。", { retry: true });
        }, 15000);
        if (!this.peer) this.peer = createPeer(undefined);
        await this.waitForPeerOpen();
        if (token !== this.connectToken) return;
        this.attachPeerHandlers();
        const storageKey = "nami.operator." + roomCode;
        if (this.tokenRoom !== roomCode) {
          this.tokenRoom = roomCode;
          this.ownerToken = crypto.randomUUID();
          try {
            this.ownerToken = sessionStorage.getItem(storageKey) || this.ownerToken;
            sessionStorage.setItem(storageKey, this.ownerToken);
          } catch {}
        }
        const conn = this.peer.connect(roomCode, { reliable: true, metadata: { token: this.ownerToken } });
        this.dataConn = conn;
        conn.on("data", data => {
          if (this.dataConn !== conn) return;
          if (data?.type === "pair-rejected") {
            try { sessionStorage.removeItem(storageKey); } catch {}
            this.tokenRoom = "";
            this.teardown("配對已解除或由其他手機控制，請在投影端確認配對。");
            return;
          }
          if (data?.type === "pair-ok") {
            clearTimeout(this.pairTimer);
            this.paired = true;
            this.reconnectRoom = roomCode;
            this.retries = 0;
            this.setConnected(true);
            this.tools.connected(roomCode);
          } else if (this.paired) this.handleStageData(data);
        });
        conn.on("close", () => { if (this.dataConn === conn) this.teardown("與投影端的連線已中斷。", { retry: true }); });
        conn.on("error", (error) => { if (this.dataConn === conn) this.teardown(`連線發生問題：${error?.message || error}`, { retry: true }); });
      } catch (error) {
        if (token === this.connectToken) this.teardown(error?.message || "無法連線。", { retry: true });
      }
    }
    waitForPeerOpen() {
      if (this.peer.open) return Promise.resolve();
      const peer = this.peer;
      return new Promise((resolve, reject) => {
        const onOpen = () => { cleanup(); resolve(); };
        const onError = (error) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error?.message || error))); };
        const onClose = () => onError(new Error("配對已取消。"));
        const cleanup = () => { peer.off("open", onOpen); peer.off("error", onError); peer.off("close", onClose); };
        peer.on("open", onOpen);
        peer.on("error", onError);
        peer.on("close", onClose);
      });
    }
    attachPeerHandlers() {
      if (this.peer._operatorHandlersAttached) return;
      this.peer._operatorHandlersAttached = true;
      const peer = this.peer;
      peer.on("error", (error) => {
        if (this.peer !== peer) return;
        if (error?.type === "peer-unavailable") {
          if (!this.reconnectRoom) this.showError("找不到這個房號，請確認投影端已開啟且房號正確。");
          this.teardown("", { retry: true });
          return;
        }
        this.showError(`連線發生問題：${error?.message || error}`);
      });
      peer.on("disconnected", () => { if (this.peer === peer && !peer.destroyed) peer.reconnect(); });
    }
    handleStageData(message) {
      if (!message || typeof message !== "object") return;
      if (message.type === "pong") { this.tools.pong(message); return; }
      if (message.type === "show-ended") { this.tools.reset(); this.resetTranscript(); return; }
      if (message.type === "status") { this.ui.stateLabel.textContent = STATE_LABELS[message.state] || message.state; return; }
      if (message.type === "connection") {
        this.geminiStatus = message.status;
        if (message.status !== "connected") { this.stopPtt(); this.resetTranscript(); }
        this.showConnection(message.status, message.retryIn);
        this.updateControls();
        return;
      }
      if (message.type === "rundown-sync") {
        try {
          const config = normalizeShowConfig({ schemaVersion: message.schemaVersion, segments: message.segments, quickNotes: message.quickNotes });
          this.showConfig = config;
          this.buildSegmentButtons(config.segments);
          this.buildQuickButtons(config.quickNotes);
          this.switching = message.switching;
          this.markSegmentActive(message.currentId || "", message.elapsed);
          this.updateControls();
        } catch (error) {
          this.showConfig = null;
          this.buildSegmentButtons([]);
          this.buildQuickButtons([]);
          this.updateControls();
          this.showError(`投影端活動設定無效：${error.message}`);
        }
        return;
      }
      if (message.type === "transcript" && ["user", "model"].includes(message.role)) {
        this.partial[message.role] = mergePartial(this.partial[message.role], normalizeTranscript(message.text));
        this.ui[message.role === "user" ? "lastHeard" : "lastReply"].textContent = this.partial[message.role];
        return;
      }
      if (message.type === "turn-complete") { this.partial = { user: "", model: "" }; return; }
      if (message.type === "segment-ack") {
        this.switching = message.status === "switching";
        if (message.status === "sent") this.markSegmentActive(message.id, message.elapsed);
        if (message.status === "failed") this.showError("切換未完成，請確認連線及備註播放狀態。");
        this.updateControls();
        return;
      }
      if (message.type === "note-ack") { this.tools.ack(message.id, message.status); return; }
      if (message.type === "notice") this.showError(message.text);
    }
    resetTranscript() {
      this.partial = { user: "", model: "" };
      this.ui.lastHeard.textContent = "尚未收音";
      this.ui.lastReply.textContent = "尚無回覆";
    }
    startPtt() {
      if (this.backupActive || this.switching || this.pttActive || !this.dataConn?.open || this.geminiStatus !== "connected") return;
      this.pttActive = true;
      this.updateControls();
      this.ui.pttButton.classList.add("is-active");
      this.ui.pttButton.setAttribute("aria-pressed", "true");
      this.ui.pttLabel.textContent = "放開＝輪到 Luna";
      this.partial = { user: "", model: "" };
      this.mic.begin().catch((error) => { this.stopPtt(); this.showError(error.message); });
    }
    stopPtt() {
      if (!this.pttActive) return;
      this.pttActive = false;
      this.ui.pttButton.classList.remove("is-active");
      this.ui.pttButton.setAttribute("aria-pressed", "false");
      this.ui.pttLabel.textContent = "按住說話";
      this.mic.end();
      this.updateControls();
    }
    canSwitch() {
      return !!(this.showConfig && this.dataConn?.open && this.geminiStatus === "connected" && !this.pttActive && !this.switching && !this.backupActive);
    }
    sendSegment(segment) {
      if (!this.canSwitch()) return;
      this.switching = true;
      this.updateControls();
      this.dataConn.send({ type: "segment", id: segment.id });
    }
    markSegmentActive(id, elapsed = 0) {
      this.segmentStart = Date.now() - elapsed;
      this.currentSegmentId = id;
      for (const button of this.ui.segmentGrid.querySelectorAll("button")) button.classList.toggle("is-active", button.dataset.segment === id);
      this.ui.currentSegmentLabel.textContent = this.showConfig?.segments.find((segment) => segment.id === id)?.label || "未開始";
    }
    sendNote() {
      const text = this.ui.noteInput.value.trim();
      if (!text || !this.canSendNote() || this.pttActive) return;
      this.deliverNote(text);
      this.ui.noteInput.value = "";
    }
    deliverNote(text, quick = false, rows) {
      if (!this.canSendNote() || this.pttActive) return;
      const message = { type: "note", id: crypto.randomUUID(), text, ...(quick && { quick: true }) }; // 快捷台詞不列入本場紀錄
      this.tools.track(message.id, text, rows);
      this.dataConn.send(message);
    }
    setConnected(connected) {
      this.cancelRetry.hidden = true;
      this.ui.pairPanel.hidden = connected;
      this.ui.controlPanel.hidden = !connected;
      this.updateControls();
      this.ui.connectButton.disabled = false;
      this.ui.connectButton.textContent = "連線";
    }
    canSendNote() {
      // 重連中也能送備註：投影端會排隊補送。
      return Boolean(!this.backupActive && this.dataConn?.open && ["connected", "connecting", "reconnecting"].includes(this.geminiStatus));
    }
    updateControls() {
      const ready = Boolean(this.dataConn?.open && this.geminiStatus === "connected");
      this.ui.pttButton.disabled = !ready || !!this.switching || !!this.backupActive;
      this.tools.timing();
      for (const button of this.ui.segmentGrid.querySelectorAll("button")) button.disabled = !this.canSwitch();
      this.ui.noteInput.disabled = !this.canSendNote();
      for (const button of this.ui.quickGrid.querySelectorAll("button")) button.disabled = !this.canSendNote();
      this.ui.stopButton.disabled = !this.dataConn?.open;
      this.ui.restartButton.hidden = !(this.dataConn?.open && ["failed", "offline"].includes(this.geminiStatus));
    }
    teardown(message, { retry = false } = {}) {
      this.connectToken++;
      this.paired = false;
      this.switching = false;
      this.backupActive = false;
      this.resetTranscript();
      this.tools.disconnected();
      clearTimeout(this.pairTimer);
      clearTimeout(this.retryTimer);
      const retrying = retry && Boolean(this.reconnectRoom) && this.retries < MAX_RETRIES;
      this.stopPtt();
      const conn = this.dataConn;
      const peer = this.peer;
      this.dataConn = null;
      this.peer = null;
      this.showConfig = null;
      this.buildSegmentButtons([]);
      this.buildQuickButtons([]);
      this.markSegmentActive("");
      try { conn?.close(); } catch (_) {}
      try { peer?.destroy(); } catch (_) {}
      if (!retrying) {
        this.mic.stop().catch(() => {});
        this.reconnectRoom = "";
        this.retries = 0;
      }
      this.geminiStatus = "offline";
      this.showConnection("offline");
      this.ui.levelBar.style.width = "0%";
      this.setConnected(false);
      if (message) this.showError(message);
      if (!retrying) return;
      this.cancelRetry.hidden = false;
      const delay = Math.min(8000, 1000 * 2 ** this.retries);
      this.retries += 1;
      this.ui.connectionLabel.textContent = `投影端重新連線中（第 ${this.retries} 次）…`;
      this.ui.roomInput.value = this.reconnectRoom;
      this.retryTimer = setTimeout(() => this.connect(), delay);
    }
    showError(message) {
      const toast = document.createElement("div");
      toast.className = "toast";
      toast.textContent = message;
      this.ui.toastRegion.append(toast);
      setTimeout(() => toast.remove(), 5200);
    }
  }

  function collectUI() {
    const byId = (id) => document.getElementById(id);
    return {
      pairPanel: byId("pairPanel"), connectForm: byId("connectForm"), roomInput: byId("roomInput"), connectButton: byId("connectButton"),
      controlPanel: byId("controlPanel"), disconnectButton: byId("disconnectButton"), restartButton: byId("restartButton"),
      stateLabel: byId("stateLabel"), connectionLabel: byId("connectionLabel"),
      segmentGrid: byId("segmentGrid"), quickGrid: byId("quickGrid"), stopButton: byId("stopButton"), currentSegmentLabel: byId("currentSegmentLabel"),
      pttButton: byId("pttButton"), pttLabel: byId("pttLabel"), levelBar: byId("levelBar"),
      noteForm: byId("noteForm"), noteInput: byId("noteInput"),
      lastHeard: byId("lastHeard"), lastReply: byId("lastReply"),
      toastRegion: byId("toastRegion"),
    };
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => new OperatorApp(), { once: true });
  else new OperatorApp();
})();
