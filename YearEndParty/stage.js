import { pcmInputLevel } from "./microphone.js";
import { GeminiLiveClient } from "./live-session.js";
import { GeminiAudioPlayer } from "./audio-player.js";
import { DEFAULT_USER_SYSTEM_PROMPT } from "./host-config.js";
import { EMOTIONS, STATES, STATE_LABELS, EventBus, AvatarStateMachine, LipSyncEngine, formatClock } from "./avatar-scene.js";
import { LunaAvatarController } from "./luna-avatar-controller.js";
import { collectSessionContext } from "./session-context.js";
import { loadClip, LINES } from "./backup-tts.js";
import { BACKUPS, randomRoomCode, createPeer } from "./webrtc-link.js";
import { DEFAULT_SHOW_CONFIG, loadShowConfig, resolveSegment } from "./show-config.js";
import { readSettings, storeSettings } from "./host-settings.js";
import { DEFAULT_VOICE, ensureVoiceOption, populateVoiceControls } from "./voice-list.js";

// stage.js — 投影端筆電使用：只負責顯示 Avatar、連線 Gemini Live、播放語音（接會場音響）。
// 不做任何現場控制——push-to-talk 與 Rundown 環節切換的指令，全部來自手機（operator.html）
// 與 16 kHz PCM 音訊一起透過同一條有序 WebRTC data channel 傳送。
// 不在這台裝置上呼叫 getUserMedia()，也不重新取樣手機音訊。
//
// 這份檔案是 YearEndParty/app.js（單機測試版原型）的姊妹版本：Luna 渲染、Lip Sync、
// State Machine 沿用；Gemini Live 與播放使用共用模組。差異在「輸入來源」——
// 從本機麥克風+本機按鈕，換成 WebRTC 遠端音訊+WebRTC 資料頻道指令。

(function () {
  "use strict";

  const SETTINGS_KEY = "year-end-party.stage.settings.v1";
  const ROOM_KEY = "year-end-party.stage.room"; // 只存 sessionStorage：同一分頁重新整理沿用房號
  const ROOM_RETRY_LIMIT = 5;
  const STATE_COPY = Object.freeze({ idle: "等待遙控端下指令", listening: "正在聽工作人員說話", thinking: "讓我想一下", speaking: "主持詞正在變成表情", interrupted: "收到，請繼續說" });
  const DEFAULT_USER_SETTINGS = Object.freeze({ voice: DEFAULT_VOICE, userSystemPrompt: DEFAULT_USER_SYSTEM_PROMPT, apiKey: "" });

  class PeerLink {
    constructor(bus) {
      this.bus = bus;
      this.peer = null;
      this.roomCode = "";
      this.dataConn = null;
      this.savedRoom = "";
      try { this.owner = sessionStorage.getItem(ROOM_KEY + ".owner"); } catch { this.owner = null; }
      this.roomRetries = 0;
      this.closing = false;
    }
    start() {
      try { this.savedRoom = sessionStorage.getItem(ROOM_KEY) || ""; } catch (_) { this.savedRoom = ""; }
      this.roomCode = this.savedRoom || randomRoomCode();
      this.openPeer(this.roomCode);
    }
    destroy() {
      this.closing = true;
      try { this.peer?.destroy(); } catch (_) { /* already destroyed */ }
    }
    openPeer(id) {
      if (this.closing) return;
      let peer;
      try { peer = createPeer(id); }
      catch (error) { this.bus.emit("peerlink.error", error); return; }
      const deadline = setTimeout(() => {
        if (this.closing || this.peer !== peer || peer.open) return;
        peer.destroy();
        if (this.roomRetries++ < ROOM_RETRY_LIMIT) this.openPeer(id);
        else this.bus.emit("peerlink.error", new Error("建立房號逾時，請確認網路後重新整理。"));
      }, 15000);
      this.peer = peer;
      peer.on("open", (peerId) => {
        clearTimeout(deadline);
        this.roomCode = peerId;
        this.roomRetries = 0;
        try { sessionStorage.setItem(ROOM_KEY, peerId); } catch (_) { /* storage may be blocked */ }
        this.bus.emit("peerlink.ready", { roomCode: peerId });
      });
      peer.on("connection", (conn) => this.attachDataConnection(conn));
      peer.on("error", (error) => {
        if (error?.type === "unavailable-id") {
          clearTimeout(deadline);
          try { peer.destroy(); } catch (_) {}
          // 重新整理後，broker 可能還沒釋放原房號：先等一下再試，手機才不用重掃。
          if (id === this.savedRoom && this.roomRetries++ < ROOM_RETRY_LIMIT) setTimeout(() => this.openPeer(id), 2000);
          else this.openPeer(randomRoomCode());
          return;
        }
        this.bus.emit("peerlink.error", error instanceof Error ? error : new Error(String(error?.message || error)));
      });
      peer.on("disconnected", () => { if (this.closing) return; this.bus.emit("peerlink.status", { status: "reconnecting" }); if (!peer.destroyed) peer.reconnect(); });
    }
    unpair() {
      const conn = this.dataConn;
      this.dataConn = null;
      this.revoked = this.owner;
      this.owner = null;
      try { sessionStorage.removeItem(ROOM_KEY + ".owner"); } catch {}
      if (conn?.open) conn.send({ type: "pair-rejected", reason: "released" });
      if (conn) setTimeout(() => conn.close(), 500);
      this.bus.emit("peerlink.disconnected", {});
    }
    attachDataConnection(conn) {
      const token = conn.metadata?.token;
      const timer = setTimeout(() => { if (!conn.open) conn.close(); }, 15000);
      conn.on("open", () => {
        clearTimeout(timer);
        if (typeof token !== "string" || token.length !== 36 || token === this.revoked || (this.owner && token !== this.owner)) {
          conn.send({ type: "pair-rejected", reason: "locked" });
          setTimeout(() => conn.close(), 500);
          return;
        }
        this.owner = token;
        try { sessionStorage.setItem(ROOM_KEY + ".owner", token); } catch {}
        const previous = this.dataConn;
        this.dataConn = conn;
        if (previous) { previous.close(); this.bus.emit("peerlink.disconnected", {}); }
        conn.send({ type: "pair-ok" });
        this.bus.emit("peerlink.connected", {});
      });
      conn.on("data", (data) => { if (this.dataConn === conn) this.bus.emit("peerlink.data", data); });
      conn.on("close", () => { if (this.dataConn !== conn) return; this.dataConn = null; this.bus.emit("peerlink.disconnected", {}); });
      conn.on("error", (error) => this.bus.emit("peerlink.error", error instanceof Error ? error : new Error(String(error?.message || error))));
    }
    send(message) {
      if (this.dataConn?.open) this.dataConn.send(message);
    }
    isConnected() { return Boolean(this.dataConn?.open); }
  }

  class App {
    constructor() {
      this.bus = new EventBus();
      this.ui = collectUI();
      this.settings = readSettings(SETTINGS_KEY, DEFAULT_USER_SETTINGS);
      this.remember = document.getElementById("rememberKey");
      this.remember.checked = !!this.settings.remember;
      document.getElementById("clearKey").onclick = () => {
        this.ui.apiKey.value = "";
        this.remember.checked = false;
        this.saveSettings();
      };
      this.startedOnce = false;
      this.showConfig = DEFAULT_SHOW_CONFIG;
      this.showConfigReady = false;
      this.stateMachine = new AvatarStateMachine(this.bus);
      this.audioPlayer = new GeminiAudioPlayer(this.bus);
      this.lipSync = new LipSyncEngine(this.audioPlayer, this.bus);
      this.avatar = new LunaAvatarController(this.ui.avatarCanvas, this.bus);
      this.gemini = new GeminiLiveClient(this.bus);
      this.peerLink = new PeerLink(this.bus);
      this.callActive = false;
      this.callToken = 0;
      this.turnComplete = false;
      this.sessionStartedAt = 0;
      this.pttActive = false;
      this.currentSegmentId = "";
      this.hasEverPaired = false;
      this.receipts = new Map();
      this.setupBackup();
      document.getElementById("unpair").onclick = () => {
        if (!confirm("解除手機配對並開放其他手機連線？")) return;
        this.peerLink.unpair();
        this.setPairPanelVisible(true);
      };
      this.lastFrame = performance.now();
      this.fps = 60;
      this.pipWindow = null;
      this.pipPlaceholder = null;
      this.loopGeneration = 0;
      this.bindEvents();
      this.avatar.load();
      this.applySettings();
      this.updateCallButton(false);
      this.setPairPanelVisible(true);
      this.setupPip();
      this.peerLink.start();
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && this.callActive) this.audioPlayer.ensureContext().catch((error) => this.showError(`AudioContext 無法恢復：${error.message}`));
      });
      window.addEventListener("pagehide", () => { this.pipWindow?.close(); this.peerLink.destroy(); this.gemini.disconnect(false); this.audioPlayer.close(); this.avatar.dispose(); });
      this.startRenderLoop();
      this.showConfigPromise = this.loadActivityConfig();
    }
    setupBackup() {
      this.backups = new Map();
      const grid = document.getElementById("backupGrid");
      const downloads = document.getElementById("backupDownloads");
      const clearDownloads = () => {
        for (const link of downloads.querySelectorAll("a")) URL.revokeObjectURL(link.href);
        downloads.replaceChildren();
      };
      const generate = document.getElementById("generateBackup");
      const report = document.getElementById("ttsStatus");
      const refresh = async (generateAll = false) => {
        const voice = this.callActive ? this.gemini.config?.voice || this.ui.voice.value : this.ui.voice.value;
        const key = this.ui.apiKey.value.trim();
        if (generateAll && !key) { report.textContent = "請先填入 Gemini API key。"; return; }
        if (!generateAll && this.backupVoice === voice) return;
        this.backupVoice = voice;
        const token = this.backupToken = Symbol();
        generate.disabled = true;
        if (!generateAll) {
          this.backups.clear();
          grid.replaceChildren();
          clearDownloads();
        }
        report.textContent = voice + " · 載入中";
        try {
          const context = new OfflineAudioContext(1, 1, 24000);
          for (const [id, label] of Object.entries(BACKUPS)) {
            if (token !== this.backupToken) return;
            if (generateAll) report.textContent = voice + " · 產生中 " + label;
            const clip = await loadClip(context, voice, id, generateAll ? key : "");
            if (token !== this.backupToken) return;
            if (!clip) continue;
            this.backups.set(id, clip);
            const button = grid.querySelector('[data-clip="' + id + '"]') || document.createElement("button");
            button.dataset.clip = id;
            button.textContent = label;
            button.title = LINES[id];
            button.onclick = () => this.playBackup(id);
            if (!button.isConnected) grid.append(button);
          }
          report.textContent = voice + " · 已載入 " + this.backups.size + "/5，請逐段試聽。";
        } catch (error) {
          if (token === this.backupToken) report.textContent = "救場語音載入失敗：" + error.message;
        } finally {
          if (token === this.backupToken) {
            generate.disabled = false;
            clearDownloads();
            for (const [id, clip] of this.backups) {
              const link = document.createElement("a");
              link.href = URL.createObjectURL(new Blob([clip.wav], { type: "audio/wav" }));
              link.download = "luna-" + voice + "-" + id + ".wav";
              link.textContent = "下載 " + BACKUPS[id] + " WAV";
              downloads.append(link);
            }
          }
        }
      };
      this.refreshBackup = refresh;
      generate.onclick = () => refresh(true);
      this.ui.voice.addEventListener("input", () => refresh());
      document.getElementById("stopLocal").onclick = () => this.stopSpeaking();
      this.bus.on("audio.drained", () => {
        if (!this.gemini.backupActive) return;
        this.gemini.backupActive = false;
        this.callActive ? this.stateMachine.toListening() : this.stateMachine.toIdle();
        this.gemini.flushNotes();
      });
      const checks = document.getElementById("checks");
      setInterval(() => {
        if (!this.ui.settingsDialog.open) return;
        checks.textContent = [this.ui.modelStatus.textContent, "Gemini " + this.ui.connectionBadge.textContent,
          "流程 " + (this.configFallback ? "使用內建設定" : this.showConfigReady ? "已驗證" : "載入中"),
          "語音 " + this.backups.size + "/5", this.ui.peerBadge.textContent,
          this.peerLink.dataConn?.open ? this.mobileCheck : ""].filter(Boolean).join(" · ");
      }, 1000);
    }
    async playBackup(id) {
      const clip = this.backups.get(id);
      if (!clip || this.pttActive || this.switching) {
        this.peerLink.send({ type: "notice", text: "語音未就緒或正在收音、切換環節。" });
        return;
      }
      try {
        const context = await this.audioPlayer.ensureContext();
        if (context.state !== "running") throw new Error();
        this.stopSpeaking();
        this.gemini.backupActive = true;
        this.lipSync.attach();
        this.stateMachine.toListening();
        this.audioPlayer.enqueue(clip.bytes, clip.rate);
        this.stateMachine.toSpeaking();
      } catch {
        this.gemini.backupActive = false;
        this.peerLink.send({ type: "notice", text: "請先在投影端點選救場語音試音。" });
        this.showError("請在投影端確認音訊輸出。");
      }
    }
    async loadActivityConfig() {
      const loaded = await loadShowConfig({ onError: (error) => { this.configFallback = true; this.showError(`活動設定檔無法載入，已使用內建預設：${error.message}`); } });
      this.showConfig = loaded;
      this.showConfigReady = true;
      this.settings.userSystemPrompt = loaded.host.userSystemPrompt;
      this.applySettings();
      this.refreshBackup();
      this.sendRundownSync();
    }
    bindEvents() {
      this.ui.startCall.addEventListener("click", () => { if (this.callActive) this.endCall(); else this.startCall(); });
      this.ui.settingsButton.addEventListener("click", () => this.openSettings());
      this.ui.pipButton?.addEventListener("click", () => this.togglePip());
      this.ui.closeSettings.addEventListener("click", () => this.closeSettings());
      this.ui.settingsDialog.addEventListener("click", (event) => { if (event.target === this.ui.settingsDialog) this.closeSettings(); });
      this.ui.toggleKey.addEventListener("click", () => { const visible = this.ui.apiKey.type === "text"; this.ui.apiKey.type = visible ? "password" : "text"; this.ui.toggleKey.textContent = visible ? "show" : "hide"; });
      this.ui.settingsForm.addEventListener("input", () => this.saveSettings());
      this.ui.loadVoices.addEventListener("click", () => this.loadVoiceList());

      this.bus.on("avatar.loading", ({ progress }) => { this.ui.modelStatus.textContent = `Luna / ${progress > 0 ? `${Math.round(progress * 100)}%` : "LOADING"}`; });
      this.bus.on("avatar.ready", () => { this.ui.modelStatus.textContent = "Luna / READY"; });
      this.bus.on("avatar.error", (error) => { this.ui.modelStatus.textContent = "Luna / ERROR"; this.showError(`Luna 載入失敗：${error.message || error}`, true); });

      this.bus.on("gemini.note", ({ id, status }) => this.ackNote(id, status));
      this.bus.on("gemini.segment-sent", () => {
        const segment = this.switching;
        if (!segment) return;
        this.switching = null;
        this.currentSegmentId = segment.id;
        this.segmentStarted = Date.now();
        this.ui.currentSegmentLabel.textContent = segment.label;
        this.peerLink.send({ type: "segment-ack", id: segment.id, status: "sent", elapsed: 0 });
      });
      this.bus.on("gemini.status", ({ status, retryIn }) => {
        if (status === "failed" && this.callActive) this.abortCall();
        this.setConnectionStatus(status, retryIn);
      });
      this.bus.on("gemini.connected", ({ model }) => { this.setConnectionStatus("connected"); this.stateMachine.toListening(); this.showToast(`已連上 ${model.replace("-preview", "")}。`); });
      this.bus.on("gemini.disconnected", () => this.setConnectionStatus("offline"));
      this.bus.on("gemini.error", (error) => this.showError(error.message));
      this.bus.on("gemini.input-start", () => { this.audioPlayer.stop(); this.lipSync.reset(); });
      this.bus.on("gemini.connection-lost", () => { this.pttActive = false; if (this.gemini.backupActive) return; this.audioPlayer.stop(); this.lipSync.reset(); this.resetEmotion(); });
      this.bus.on("gemini.avatar-emotion", ({ emotion }) => { this.bus.emit("avatar.emotion", { emotion }); });
      this.bus.on("gemini.user-transcript", (text) => { this.stateMachine.toThinking(); this.turnComplete = false; this.peerLink.send({ type: "transcript", role: "user", text }); });
      this.bus.on("gemini.model-transcript", (text) => { this.peerLink.send({ type: "transcript", role: "model", text }); });
      this.bus.on("gemini.audio", ({ bytes, sampleRate }) => { this.audioPlayer.enqueue(bytes, sampleRate); });
      this.bus.on("gemini.response-pending", () => { this.turnComplete = false; });
      this.bus.on("gemini.audio-turn", () => { this.stateMachine.toSpeaking(); this.turnComplete = false; });
      this.bus.on("gemini.interrupted", () => { if (this.gemini.backupActive) return; this.audioPlayer.stop(); this.lipSync.reset(); this.resetEmotion(); this.stateMachine.transition(STATES.INTERRUPTED); this.stateMachine.toListening(); });
      this.bus.on("gemini.turn-complete", () => { this.turnComplete = true; this.peerLink.send({ type: "turn-complete" }); });

      this.bus.on("peerlink.ready", ({ roomCode }) => this.showRoomCode(roomCode));
      this.bus.on("peerlink.connected", () => {
        this.hasEverPaired = true; this.setPeerStatus(true); this.setPairPanelVisible(false);
        this.peerLink.send({ type: "connection", status: this.connectionStatus || "offline", retryIn: Math.max(0, (this.retryAt || 0) - Date.now()) });
        this.peerLink.send({ type: "status", state: this.stateMachine.state });
        this.sendRundownSync();
      });
      this.bus.on("peerlink.disconnected", () => { this.setPeerStatus(false); this.stopPtt(); if (!this.hasEverPaired) this.setPairPanelVisible(true); });
      this.bus.on("peerlink.error", (error) => this.showError(`遙控端連線發生問題：${error.message}`));
      this.bus.on("peerlink.data", (message) => this.handlePeerData(message));
    }
    handlePeerData(message) {
      if (!message || typeof message !== "object") return;
      if (message.type === "ping") {
        this.mobileCheck = (message.mic ? "麥克風可用" : "請檢查麥克風") + (Number.isFinite(message.rtt) ? " · " + message.rtt + " ms" : "");
        this.peerLink.send({ type: "pong", at: message.at, backups: [...this.backups.keys()], backupActive: !!this.gemini.backupActive });
        return;
      }
      if (message.type === "play-backup") { this.playBackup(message.id); return; }
      if (message.type === "note-query") {
        const status = this.receipts.get(message.id);
        this.peerLink.send({ type: "note-ack", id: message.id, status: status || "unknown" });
        return;
      }
      if (message.type === "ptt") { message.active ? this.startPtt() : this.stopPtt(); return; }
      if (message.type === "audio") {
        const bytes = message.bytes instanceof ArrayBuffer ? new Uint8Array(message.bytes) : message.bytes;
        if (this.pttActive && bytes instanceof Uint8Array && bytes.byteLength <= 640 && bytes.byteLength % 2 === 0) {
          this.bus.emit("audio.input-level", { level: pcmInputLevel(bytes) });
          this.gemini.sendAudio(bytes);
        }
        return;
      }
      if (message.type === "segment") {
        const segment = resolveSegment(this.showConfig, message.id);
        if (segment) this.activateSegment(segment);
        else this.peerLink.send({ type: "segment-ack", status: "failed", id: message.id });
        return;
      }
      if (message.type === "note") { this.deliverNote(message.text, message.quick, message.id); return; }
      if (message.type === "stop") { this.stopSpeaking(); return; }
      if (message.type === "restart") this.restartCall();
    }
    stopSpeaking() {
      this.gemini.backupActive = false;
      if (this.switching) {
        this.peerLink.send({ type: "segment-ack", status: "failed", id: this.switching.id });
        this.switching = null;
        this.gemini.pendingSegmentContext = "";
      }
      this.gemini.stopSpeaking();
      this.peerLink.send({ type: "turn-complete" });
      this.audioPlayer.stop();
      this.lipSync.reset();
      this.resetEmotion();
      this.callActive ? this.stateMachine.toListening() : this.stateMachine.toIdle();
    }
    ackNote(id, status, text) {
      if (id) this.receipts.set(id, status);
      this.peerLink.send({ type: "note-ack", id, status, text: id ? undefined : text });
    }
    deliverNote(raw, quick = false, id) {
      const text = String(raw || "").trim();
      if (id && this.receipts.has(id)) return this.ackNote(id, this.receipts.get(id));
      const status = this.callActive ? this.gemini.sendNote(text, { remember: !quick, id }) : "rejected";
      if (status === "sent") this.stateMachine.toThinking();
      if (!id || status !== "sent") this.ackNote(id, status, text);
    }
    restartCall() {
      if (this.callActive) return;
      // 沒有使用者手勢不能建立 AudioContext，所以只能重啟「曾在投影端按過開始」的通話。
      if (!this.startedOnce || !this.audioPlayer.getContext()) { this.peerLink.send({ type: "notice", text: "請先在投影端按一次「開始對話」。" }); return; }
      this.startCall();
    }
    startPtt() {
      if (this.pttActive || this.gemini.backupActive) return;
      if (!this.callActive || !this.gemini.isConnected()) { this.showError("尚未開始對話，無法送話。", true); return; }
      this.pttActive = true;
      this.gemini.activityStart();
      this.stateMachine.toListening();
    }
    stopPtt() {
      if (!this.pttActive) return;
      this.pttActive = false;
      this.gemini.activityEnd();
      this.stateMachine.toThinking();
    }
    activateSegment(segment) {
      if (this.switching) return;
      if (this.callActive && !this.pttActive && !this.gemini.backupActive && this.gemini.isConnected() && !this.gemini.pendingNotes.length && !this.gemini.activeNote) {
        this.switching = segment;
        this.peerLink.send({ type: "segment-ack", status: "switching", id: segment.id });
        if (this.gemini.switchSegment(segment.context, segment.label)) {
          this.stateMachine.toThinking();
          return;
        }
        this.switching = null;
      }
      this.peerLink.send({ type: "segment-ack", status: "failed", id: segment.id });
    }
    sendRundownSync() {
      if (!this.showConfigReady) return;
      this.peerLink.send({ type: "rundown-sync", schemaVersion: this.showConfig.schemaVersion, segments: this.showConfig.segments, quickNotes: this.showConfig.quickNotes, currentId: this.currentSegmentId, elapsed: this.segmentStarted ? Date.now() - this.segmentStarted : 0, switching: this.switching?.id });
    }
    applySettings() {
      ensureVoiceOption(this.ui.voice, this.settings.voice);
      this.ui.voice.value = this.settings.voice;
      this.ui.userSystemPrompt.value = this.settings.userSystemPrompt || DEFAULT_USER_SYSTEM_PROMPT;
      this.ui.apiKey.value = this.settings.apiKey || "";
    }
    saveSettings() {
      this.settings = {
        voice: this.ui.voice.value,
        userSystemPrompt: this.ui.userSystemPrompt.value.trim() || DEFAULT_USER_SYSTEM_PROMPT,
        apiKey: this.ui.apiKey.value.trim(),
        femaleVoiceOnly: true,
      };
      try { storeSettings(SETTINGS_KEY, this.settings, this.remember.checked); }
      catch { this.showError("瀏覽器無法更新金鑰儲存設定。"); }
    }
    // gemini-4-live 的聲音有 2000 多種，按需向 Voices API 載入，依語言挑選。
    async loadVoiceList() {
      const button = this.ui.loadVoices;
      button.disabled = true;
      button.textContent = "載入中…";
      try {
        const result = await populateVoiceControls({ apiKey: this.ui.apiKey.value.trim(), voiceSelect: this.ui.voice, languageSelect: this.ui.voiceLang });
        this.saveSettings();
        this.refreshBackup();
        this.showToast(`已載入 ${result.count} 種聲音（${result.languages} 種語言）。`);
      } catch (error) {
        this.showError(error.message || "聲音清單載入失敗。", true);
      } finally {
        button.disabled = false;
        button.textContent = "載入清單";
      }
    }
    collectConfig() {
      const apiKey = this.ui.apiKey.value.trim();
      const userSystemPrompt = this.ui.userSystemPrompt.value.trim() || DEFAULT_USER_SYSTEM_PROMPT;
      return { apiKey, voice: this.ui.voice.value, userSystemPrompt };
    }
    async startCall() {
      if (this.callActive || this.gemini.backupActive) return;
      await (this.showConfigPromise || Promise.resolve());
      const config = this.collectConfig();
      if (!config.apiKey) { this.showError("請先點擊右上角設定 icon 貼上 Gemini API key。", true); this.openSettings(); this.ui.apiKey.focus(); return; }
      this.saveSettings();
      this.startedOnce = true;
      const callToken = ++this.callToken;
      this.callActive = true;
      this.sessionStartedAt = performance.now();
      this.turnComplete = false;
      this.updateCallButton(true);
      this.setConnectionStatus("connecting");
      try {
        await this.audioPlayer.ensureContext();
        if (!this.callActive || callToken !== this.callToken) return;
        this.lipSync.attach();
        const sessionContext = await collectSessionContext();
        if (!this.callActive || callToken !== this.callToken) return;
        this.gemini.start({ ...config, sessionContext });
        this.refreshBackup?.();
        this.stateMachine.toListening();
      } catch (error) {
        if (!this.callActive || callToken !== this.callToken) return;
        await this.abortCall();
        this.showError(error.message || "無法開始通話。", true);
      }
    }
    async endCall() {
      this.stopSpeaking();
      this.switching = null;
      this.gemini.clearMemory();
      this.receipts.clear();
      this.currentSegmentId = "";
      this.segmentStarted = 0;
      this.ui.currentSegmentLabel.textContent = "未開始";
      this.sendRundownSync();
      this.peerLink.send({ type: "show-ended" });
      await this.abortCall();
    }
    async abortCall() {
      if (this.switching) this.peerLink.send({ type: "segment-ack", status: "failed", id: this.switching.id });
      this.switching = null;
      this.callToken += 1;
      this.callActive = false;
      this.pttActive = false;
      this.gemini.disconnect();
      if (!this.gemini.backupActive) this.audioPlayer.stop();
      this.lipSync.reset();
      this.resetEmotion();
      this.stateMachine.toIdle();
      this.refreshBackup?.();
      this.updateCallButton(false);
      this.sessionStartedAt = 0;
    }
    openSettings() {
      if (this.ui.settingsDialog.open) return;
      if (typeof this.ui.settingsDialog.showModal === "function") this.ui.settingsDialog.showModal();
      else this.ui.settingsDialog.setAttribute("open", "");
    }
    closeSettings() {
      if (typeof this.ui.settingsDialog.close === "function" && this.ui.settingsDialog.open) this.ui.settingsDialog.close();
      else this.ui.settingsDialog.removeAttribute("open");
    }
    // 浮動視窗（Document Picture-in-Picture）：把 #stageVisual 這塊 DOM 原地搬進一個獨立的
    // 常駐頂層小視窗，可拖曳、可縮放，切換分頁去開小遊戲／抽獎頁面時仍浮在最上層。
    // 純附加功能——不支援的瀏覽器直接隱藏按鈕，其餘連線／播放／狀態機邏輯完全不受影響；
    // 只有 renderLoop 的 requestAnimationFrame 來源會跟著目前畫面所在的視窗切換，
    // 這是避免分頁被切到背景時動畫被瀏覽器節流卡住的必要作法。
    setupPip() {
      if (!this.ui.pipButton || !("documentPictureInPicture" in window)) return;
      this.ui.pipButton.hidden = false;
    }
    async togglePip() {
      if (this.pipWindow) {
        const pipWindow = this.pipWindow;
        this.exitPip();
        pipWindow.close();
        return;
      }
      await this.enterPip();
    }
    async enterPip() {
      const stageVisual = this.ui.stageVisual;
      const rect = stageVisual.getBoundingClientRect();
      let pipWindow;
      try {
        pipWindow = await documentPictureInPicture.requestWindow({
          width: Math.max(240, Math.round(rect.width) || 360),
          height: Math.max(240, Math.round(rect.height) || 480),
        });
      } catch (error) {
        this.showError(`無法開啟浮動視窗：${error.message || error}`, true);
        return;
      }
      this.pipWindow = pipWindow;
      for (const styleSheet of document.styleSheets) {
        if (!styleSheet.href) continue;
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = styleSheet.href;
        pipWindow.document.head.append(link);
      }
      pipWindow.document.title = document.title;
      pipWindow.document.body.classList.add("stage-pip-body");
      this.pipPlaceholder = document.createComment("stage-visual-placeholder");
      stageVisual.before(this.pipPlaceholder);
      pipWindow.document.body.append(stageVisual);
      this.avatar.resize();
      this.startRenderLoop();
      pipWindow.addEventListener("resize", () => this.avatar.resize());
      pipWindow.addEventListener("pagehide", () => { if (this.pipWindow === pipWindow) this.exitPip(); }, { once: true });
      this.updatePipButton(true);
      this.closeSettings();
    }
    exitPip() {
      if (!this.pipWindow) return;
      const stageVisual = this.ui.stageVisual;
      if (this.pipPlaceholder?.parentNode) {
        this.pipPlaceholder.replaceWith(stageVisual);
      }
      this.pipPlaceholder = null;
      this.pipWindow = null;
      this.avatar.resize();
      this.startRenderLoop();
      this.updatePipButton(false);
    }
    updatePipButton(active) {
      if (!this.ui.pipButton) return;
      this.ui.pipButton.classList.toggle("is-active", active);
      this.ui.pipButton.setAttribute("aria-pressed", String(active));
      this.ui.pipButton.title = active ? "取消浮動視窗" : "浮動視窗（切換分頁時仍會顯示在最上層）";
    }
    setEmotion(emotion) {
      if (!EMOTIONS.includes(emotion)) return;
      this.bus.emit("avatar.emotion", { emotion });
    }
    updateCallButton(active) {
      this.ui.startCall.classList.toggle("is-active", active);
      this.ui.startCall.setAttribute("aria-pressed", String(active));
      const label = active ? "結束對話" : "開始對話";
      this.ui.startCall.setAttribute("aria-label", label);
      this.ui.startCall.title = label;
      this.ui.callButtonIcon.textContent = active ? "×" : "◉";
      this.ui.callButtonLabel.textContent = label;
    }
    setConnectionStatus(status, retryIn) {
      this.connectionStatus = status;
      this.retryAt = Date.now() + (retryIn || 0);
      const label = { connected: "CONNECTED", connecting: "CONNECTING", reconnecting: "RECONNECTING", failed: "FAILED", offline: "OFFLINE" }[status] || String(status).toUpperCase();
      this.ui.connectionBadge.textContent = label;
      this.ui.connectionBadge.dataset.status = status;
      this.peerLink.send({ type: "connection", status, retryIn });
    }
    setPeerStatus(connected) {
      this.ui.peerBadge.textContent = connected ? "遙控端已連線" : "等待遙控端連線";
      this.ui.peerBadge.dataset.status = connected ? "connected" : "offline";
    }
    showRoomCode(roomCode) {
      this.ui.roomCode.textContent = roomCode;
      const operatorUrl = new URL("./operator.html", location.href);
      operatorUrl.searchParams.set("room", roomCode);
      this.ui.roomUrl.textContent = this.ui.roomUrl.href = operatorUrl.toString();
      this.ui.qrLink.href = operatorUrl.toString();
      if (globalThis.QRCode?.toCanvas) {
        globalThis.QRCode.toCanvas(this.ui.qrCanvas, operatorUrl.toString(), { width: 176, margin: 1 }, (error) => { if (error) this.showError("QR code 產生失敗，請直接用房號配對。"); });
      }
    }
    setPairPanelVisible(visible) {
      this.ui.pairPanel.hidden = !visible;
    }
    showToast(message) {
      const toast = document.createElement("div"); toast.className = "toast"; toast.textContent = message; this.ui.toastRegion.append(toast);
      setTimeout(() => toast.remove(), 4200);
    }
    showError(message, persistent = false) {
      const toast = document.createElement("div"); toast.className = "toast"; toast.textContent = message; this.ui.toastRegion.append(toast);
      setTimeout(() => toast.remove(), persistent ? 7200 : 4800);
    }
    // startRenderLoop 用世代編號（loopGeneration）保護：進出浮動視窗時會重新呼叫它，
    // 讓迴圈立刻改綁到目前正確的視窗。舊迴圈下一次要排下一幀時發現世代編號已經變了就
    // 自行停止，避免浮動視窗關閉瞬間「上一輪排給它的 requestAnimationFrame 永遠不會觸發」
    // 導致整個動畫迴圈跟著停擺、Avatar 搬回原本視窗後卻不會再更新畫面。
    startRenderLoop() {
      const generation = ++this.loopGeneration;
      const step = () => {
        if (generation !== this.loopGeneration) return;
        this.renderFrame();
        (this.pipWindow || window).requestAnimationFrame(step);
      };
      step();
    }
    renderFrame() {
      const now = performance.now();
      const delta = Math.min(.1, Math.max(.001, (now - this.lastFrame) / 1000));
      this.lastFrame = now;
      this.fps += ((1 / delta) - this.fps) * .08;
      this.lipSync.update(delta);
      this.avatar.update(delta, this.audioPlayer.isPlaying());
      this.updateUI(now);
    }
    updateUI(now) {
      const state = this.stateMachine.getState();
      if (this.ui.stageCard.dataset.state !== state) {
        this.ui.stageCard.dataset.state = state;
        this.peerLink.send({ type: "status", state });
      }
      this.ui.avatarStateLabel.textContent = STATE_LABELS[state];
      this.ui.stageStateCopy.textContent = STATE_COPY[state];
      const output = this.avatar.outputLevel;
      this.ui.outputLevelValue.textContent = `${Math.round(output * 100)}%`;
      this.ui.outputLevelBar.style.width = `${Math.round(output * 100)}%`;
      if (this.sessionStartedAt) { const seconds = Math.floor((now - this.sessionStartedAt) / 1000); this.ui.sessionClock.textContent = formatClock(seconds); } else this.ui.sessionClock.textContent = "00:00";
      if (!this.gemini.backupActive && this.callActive && this.turnComplete && !this.gemini.responsePending && !this.gemini.inputActive && !this.audioPlayer.isPlaying() && (state === STATES.SPEAKING || state === STATES.THINKING)) { this.stateMachine.toListening(); this.resetEmotion(); }
    }
    resetEmotion() { this.bus.emit("avatar.emotion", { emotion: "neutral" }); this.bus.emit("avatar.gesture-reset", {}); }
  }

  function collectUI() {
    const byId = (id) => document.getElementById(id);
    return {
      avatarCanvas: byId("avatarCanvas"), stageVisual: byId("stageVisual"), modelStatus: byId("modelStatus"), stageCard: byId("stageCard"), avatarStateLabel: byId("avatarStateLabel"), stageStateCopy: byId("stageStateCopy"), outputLevelValue: byId("outputLevelValue"), outputLevelBar: byId("outputLevelBar"), currentSegmentLabel: byId("currentSegmentLabel"),
      startCall: byId("startCall"), callButtonIcon: byId("callButtonIcon"), callButtonLabel: byId("callButtonLabel"), settingsButton: byId("settingsButton"), settingsDialog: byId("settingsDialog"), closeSettings: byId("closeSettings"), connectionBadge: byId("connectionBadge"), settingsForm: byId("settingsForm"), apiKey: byId("apiKey"), toggleKey: byId("toggleKey"), voice: byId("voice"), voiceLang: byId("voiceLang"), loadVoices: byId("loadVoices"), userSystemPrompt: byId("userSystemPrompt"), sessionClock: byId("sessionClock"), toastRegion: byId("toastRegion"),
      pairPanel: byId("pairPanel"), roomCode: byId("roomCode"), roomUrl: byId("roomUrl"), qrCanvas: byId("qrCanvas"), qrLink: byId("qrLink"), peerBadge: byId("peerBadge"),
      pipButton: byId("pipButton"),
    };
  }


  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => new App(), { once: true });
  else new App();
})();
