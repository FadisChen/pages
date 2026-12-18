import { MicrophoneInput } from "./microphone.js";
import { GeminiLiveClient } from "./live-session.js";
import { GeminiAudioPlayer } from "./audio-player.js";
import { DEFAULT_USER_SYSTEM_PROMPT } from "./host-config.js";
import { EMOTIONS, STATES, STATE_LABELS, EventBus, AvatarStateMachine, LipSyncEngine, VRMAvatarController, formatClock } from "./avatar-scene.js";
import { collectSessionContext } from "./session-context.js";
import { mergePartial, normalizeTranscript } from "./transcript.js";
import { DEFAULT_SHOW_CONFIG, loadShowConfig } from "./show-config.js";
import { DEFAULT_VOICE, ensureVoiceOption, populateVoiceControls, toFemaleVoice } from "./voice-list.js";

// 這個檔案是 web/Avatar/app.js 的分支版本：沿用同一套 VRM / Gemini Live / Lip Sync 架構，
// 但把「使用者開麥克風、伺服器自動偵測講話起訖」改成「工作人員按住按鈕才送話（push-to-talk）」，
// 並加入尾牙 Rundown 環節切換。Gemini、收音與播放使用 YearEndParty 共用模組；
// emotion、session context、transcript 與 gesture 均由 YearEndParty 自己提供；VRM 模型與背景圖仍
// 透過相對路徑共用既有二進位資產，避免在 repo 裡重複存放大型檔案。

(function () {
  "use strict";

  const SETTINGS_KEY = "year-end-party.host.settings.v1";
  const STATE_COPY = Object.freeze({ idle: "按住「按住說話」就能對她下指令", listening: "正在聽工作人員說話", thinking: "讓我想一下", speaking: "主持詞正在變成表情", interrupted: "收到，請繼續說" });
  const DEFAULT_USER_SETTINGS = Object.freeze({ voice: DEFAULT_VOICE, userSystemPrompt: DEFAULT_USER_SYSTEM_PROMPT, apiKey: "" });

  class TranscriptView {
    constructor(element) { this.element = element; this.last = new Map(); }
    add(role, text, merge = false) {
      const clean = normalizeTranscript(text);
      if (!clean) return;
      const previous = this.last.get(role);
      if (merge && previous) { previous.text = mergePartial(previous.text, clean); previous.bubble.textContent = previous.text; this.scroll(); return; }
      const article = document.createElement("article");
      article.className = `message ${role}`;
      const meta = document.createElement("span"); meta.className = "message-meta"; meta.textContent = role === "user" ? "STAFF" : role === "model" ? "NAMI" : "SYSTEM";
      const bubble = document.createElement("div"); bubble.className = "message-bubble"; bubble.textContent = clean;
      article.append(meta, bubble); this.element.append(article);
      this.last.set(role, { element: article, bubble, text: clean });
      while (this.element.children.length > 30) this.element.firstElementChild.remove();
      this.scroll();
    }
    clearPartial(role) { this.last.delete(role); }
    scroll() { this.element.scrollTop = this.element.scrollHeight; }
  }

  class App {
    constructor() {
      this.bus = new EventBus();
      this.ui = collectUI();
      this.settings = loadSettings();
      this.showConfig = DEFAULT_SHOW_CONFIG;
      this.showConfigReady = false;
      this.stateMachine = new AvatarStateMachine(this.bus);
      this.audioPlayer = new GeminiAudioPlayer(this.bus);
      this.mic = new MicrophoneInput(this.audioPlayer, this.bus);
      this.lipSync = new LipSyncEngine(this.audioPlayer, this.bus);
      this.avatar = new VRMAvatarController(this.ui.avatarCanvas, this.ui.stageVisual, this.bus);
      this.gemini = new GeminiLiveClient(this.bus);
      this.transcript = new TranscriptView(this.ui.transcript);
      this.callActive = false;
      this.callToken = 0;
      this.turnComplete = false;
      this.sessionStartedAt = 0;
      this.pttActive = false;
      this.currentSegmentId = "";
      this.lastFrame = performance.now();
      this.fps = 60;
      this.buildRundownBar([]);
      this.bindEvents();
      this.applySettings();
      this.updateCallButton(false);
      this.updatePttButton();
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && this.callActive) this.audioPlayer.ensureContext().catch((error) => this.showError(`AudioContext 無法恢復：${error.message}`));
      });
      window.addEventListener("pagehide", () => { this.gemini.disconnect(false); this.mic.stop(); this.audioPlayer.close(); this.avatar.dispose(); });
      this.renderLoop();
      this.showConfigPromise = this.loadActivityConfig();
    }
    async loadActivityConfig() {
      const loaded = await loadShowConfig({ onError: (error) => this.showError(`活動設定檔無法載入，已使用內建預設：${error.message}`) });
      this.showConfig = loaded;
      this.showConfigReady = true;
      this.settings.userSystemPrompt = loaded.host.userSystemPrompt;
      this.applySettings();
      this.buildRundownBar();
    }
    buildRundownBar(segments = this.showConfig.segments) {
      const container = this.ui.rundownBar;
      if (!container) return;
      container.innerHTML = "";
      for (const segment of segments) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "segment-button";
        button.textContent = segment.label;
        button.dataset.segment = segment.id;
        button.addEventListener("click", () => this.activateSegment(segment));
        container.append(button);
      }
    }
    bindEvents() {
      this.ui.startCall.addEventListener("click", () => { if (this.callActive) this.endCall(); else this.startCall(); });
      this.ui.settingsButton.addEventListener("click", () => this.openSettings());
      this.ui.closeSettings.addEventListener("click", () => this.closeSettings());
      this.ui.settingsDialog.addEventListener("click", (event) => { if (event.target === this.ui.settingsDialog) this.closeSettings(); });
      this.ui.toggleKey.addEventListener("click", () => { const visible = this.ui.apiKey.type === "text"; this.ui.apiKey.type = visible ? "password" : "text"; this.ui.toggleKey.textContent = visible ? "show" : "hide"; });
      this.ui.settingsForm.addEventListener("input", () => this.saveSettings());
      this.ui.loadVoices.addEventListener("click", () => this.loadVoiceList());
      this.ui.textForm.addEventListener("submit", (event) => { event.preventDefault(); this.sendText(); });
      this.bindPtt();
      this.bus.on("avatar.loading", ({ progress }) => { this.ui.modelStatus.textContent = `VRM / ${progress > 0 ? `${Math.round(progress * 100)}%` : "LOADING"}`; });
      this.bus.on("avatar.ready", () => { this.ui.modelStatus.textContent = "VRM / READY"; });
      this.bus.on("avatar.error", (error) => { this.ui.modelStatus.textContent = "VRM / ERROR"; this.showError(`VRM 載入失敗：${error.message || error}`, true); });
      this.bus.on("gemini.status", ({ status }) => {
        if (status === "failed" && this.callActive) this.abortCall();
        this.setConnectionStatus(status);
        this.updatePttButton();
      });
      this.bus.on("gemini.connected", ({ model }) => { this.setConnectionStatus("connected"); this.stateMachine.toListening(); this.updatePttButton(); this.addSystem(`已連上 ${model.replace("-preview", "")}，請按住「按住說話」向 Nami 下指令，或用環節按鈕切換現場狀況。`); });
      this.bus.on("gemini.disconnected", () => { this.setConnectionStatus("offline"); this.updatePttButton(); });
      this.bus.on("gemini.error", (error) => this.showError(error.message));
      this.bus.on("gemini.input-start", () => { this.audioPlayer.stop(); this.lipSync.reset(); this.transcript.clearPartial("user"); });
      this.bus.on("gemini.connection-lost", () => { this.stopPtt(); this.audioPlayer.stop(); this.lipSync.reset(); this.resetEmotion(); });
      this.bus.on("gemini.avatar-emotion", ({ emotion }) => { this.bus.emit("avatar.emotion", { emotion }); });
      this.bus.on("gemini.user-transcript", (text) => { this.stateMachine.toThinking(); this.transcript.add("user", text, true); this.turnComplete = false; });
      this.bus.on("gemini.model-transcript", (text) => { this.transcript.add("model", text, true); });
      this.bus.on("gemini.audio", ({ bytes, sampleRate }) => { this.audioPlayer.enqueue(bytes, sampleRate); });
      this.bus.on("gemini.response-pending", () => { this.turnComplete = false; });
      this.bus.on("gemini.audio-turn", () => { this.stateMachine.toSpeaking(); this.turnComplete = false; });
      this.bus.on("gemini.interrupted", () => { this.audioPlayer.stop(); this.lipSync.reset(); this.resetEmotion(); this.stateMachine.transition(STATES.INTERRUPTED); this.stateMachine.toListening(); this.transcript.clearPartial("model"); });
      this.bus.on("gemini.turn-complete", () => { this.turnComplete = true; this.transcript.clearPartial("model"); });
    }
    // Push-to-talk：用 Pointer Capture 確保放開時一定能收到 pointerup，
    // 即使手指/滑鼠在按下後移出了按鈕範圍（做法跟 VRMAvatarController 的拖曳旋轉一致）。
    bindPtt() {
      const button = this.ui.pttButton;
      if (!button) return;
      const down = (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.preventDefault();
        try { button.setPointerCapture(event.pointerId); } catch (_) { /* capture is optional */ }
        this.startPtt();
      };
      const up = (event) => {
        try { button.releasePointerCapture(event.pointerId); } catch (_) { /* already released */ }
        this.stopPtt();
      };
      button.addEventListener("pointerdown", down, { passive: false });
      button.addEventListener("pointerup", up);
      button.addEventListener("pointercancel", up);
      button.addEventListener("lostpointercapture", up);
      button.addEventListener("contextmenu", (event) => event.preventDefault());
      window.addEventListener("blur", () => this.stopPtt());
      document.addEventListener("visibilitychange", () => { if (document.hidden) this.stopPtt(); });
    }
    startPtt() {
      if (this.pttActive) return;
      if (!this.callActive || !this.gemini.isConnected()) { this.showError("請先按「開始對話」並等待連線完成，才能按住說話。", true); return; }
      this.pttActive = true;
      this.updatePttButton();
      this.mic.begin().catch((error) => { this.stopPtt(); this.showError(error.message); });
      this.stateMachine.toListening();
    }
    stopPtt() {
      if (!this.pttActive) return;
      this.pttActive = false;
      this.updatePttButton();
      this.mic.end();
      this.stateMachine.toThinking();
    }
    updatePttButton() {
      const button = this.ui.pttButton;
      if (!button) return;
      const enabled = this.callActive && this.gemini.isConnected();
      button.disabled = !enabled;
      button.classList.toggle("is-active", this.pttActive);
      button.setAttribute("aria-pressed", String(this.pttActive));
      this.ui.pttLabel.textContent = this.pttActive ? "放開結束＋輪到 Nami" : "按住說話";
    }
    activateSegment(segment) {
      if (!this.callActive) { this.showError("請先開始對話，再切換環節。", true); return; }
      this.currentSegmentId = segment.id;
      this.ui.currentSegmentLabel.textContent = segment.label;
      for (const button of this.ui.rundownBar.querySelectorAll("button")) button.classList.toggle("is-active", button.dataset.segment === segment.id);
      if (this.gemini.switchSegment(segment.context, segment.label)) { this.addSystem(`環節切換（重新連線）：${segment.label}`, false); this.stateMachine.toThinking(); }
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
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch (_) { /* storage may be blocked */ }
    }
    // gemini-4-live 的聲音有 2000 多種，按需向 Voices API 載入，依語言挑選。
    async loadVoiceList() {
      const button = this.ui.loadVoices;
      button.disabled = true;
      button.textContent = "載入中…";
      try {
        const result = await populateVoiceControls({ apiKey: this.ui.apiKey.value.trim(), voiceSelect: this.ui.voice, languageSelect: this.ui.voiceLang });
        this.saveSettings();
        this.addSystem(`已載入 ${result.count} 種聲音（${result.languages} 種語言）。`, false);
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
      if (this.callActive) return;
      await (this.showConfigPromise || Promise.resolve());
      const config = this.collectConfig();
      if (!config.apiKey) { this.showError("請先點擊右上角設定 icon 貼上 Gemini API key。", true); this.openSettings(); this.ui.apiKey.focus(); return; }
      this.saveSettings();
      const callToken = ++this.callToken;
      this.callActive = true;
      this.sessionStartedAt = performance.now();
      this.turnComplete = false;
      this.updateCallButton(true);
      this.updatePttButton();
      this.setConnectionStatus("connecting");
      try {
        await this.audioPlayer.ensureContext();
        if (!this.callActive || callToken !== this.callToken) return;
        this.lipSync.attach();
        // 麥克風串流在通話期間持續開啟（避免每次按 push-to-talk 都重新跳權限視窗），
        // 起訖與 PCM 由 audio thread 依序送出，放開時仍會送完最後一個不足 20ms 的 frame。
        await this.mic.start((message) => {
          if (message.type === "ptt") message.active ? this.gemini.activityStart() : this.gemini.activityEnd();
          else if (message.type === "audio") this.gemini.sendAudio(message.bytes);
        });
        if (!this.callActive || callToken !== this.callToken) return;
        const sessionContext = await collectSessionContext();
        if (!this.callActive || callToken !== this.callToken) return;
        this.gemini.start({ ...config, sessionContext });
        this.stateMachine.toListening();
        this.addSystem("正在取得麥克風與環境資訊，準備建立 Live session…");
      } catch (error) {
        if (!this.callActive || callToken !== this.callToken) return;
        await this.abortCall();
        this.showError(error.message || "無法開始通話。", true);
      }
    }
    async endCall() {
      this.gemini.clearMemory();
      await this.abortCall();
      this.addSystem("通話已結束。音訊與逐字稿仍只存在此頁面記憶體中。");
    }
    async abortCall() {
      this.callToken += 1;
      this.callActive = false;
      this.pttActive = false;
      this.gemini.disconnect();
      const stopped = this.mic.stop();
      this.audioPlayer.stop();
      this.lipSync.reset();
      this.resetEmotion();
      this.stateMachine.toIdle();
      this.updateCallButton(false);
      this.updatePttButton();
      this.sessionStartedAt = 0;
      await stopped;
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
    sendText() {
      const text = this.ui.textInput.value.trim();
      if (!text) return;
      const status = this.callActive ? this.gemini.sendNote(text) : "rejected";
      if (status === "rejected") { this.showError("請先開始對話，再送出文字。", true); return; }
      this.transcript.add("user", text);
      this.ui.textInput.value = "";
      if (status === "sent") this.stateMachine.toThinking();
      else this.addSystem("Nami 重新連線中，文字已排隊，恢復後自動送出。", false);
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
    setConnectionStatus(status) {
      const label = { connected: "CONNECTED", connecting: "CONNECTING", reconnecting: "RECONNECTING", failed: "FAILED", offline: "OFFLINE" }[status] || String(status).toUpperCase();
      this.ui.connectionBadge.textContent = label;
      this.ui.connectionBadge.dataset.status = status;
    }
    addSystem(text, dedupe = true) {
      if (dedupe && this.ui.transcript.lastElementChild?.textContent.includes(text)) return;
      this.transcript.add("system", text);
    }
    showError(message, persistent = false) {
      const toast = document.createElement("div"); toast.className = "toast"; toast.textContent = message; this.ui.toastRegion.append(toast);
      setTimeout(() => toast.remove(), persistent ? 7200 : 4800);
    }
    renderLoop() {
      const now = performance.now();
      const delta = Math.min(.1, Math.max(.001, (now - this.lastFrame) / 1000));
      this.lastFrame = now;
      this.fps += ((1 / delta) - this.fps) * .08;
      this.lipSync.update(delta);
      this.avatar.update(delta, this.audioPlayer.isPlaying());
      this.updateUI(now);
      requestAnimationFrame(() => this.renderLoop());
    }
    updateUI(now) {
      const state = this.stateMachine.getState();
      this.ui.stageCard.dataset.state = state;
      this.ui.avatarStateLabel.textContent = STATE_LABELS[state];
      this.ui.stageStateCopy.textContent = STATE_COPY[state];
      const output = this.avatar.outputLevel;
      this.ui.outputLevelValue.textContent = `${Math.round(output * 100)}%`;
      this.ui.outputLevelBar.style.width = `${Math.round(output * 100)}%`;
      if (this.sessionStartedAt) { const seconds = Math.floor((now - this.sessionStartedAt) / 1000); this.ui.sessionClock.textContent = formatClock(seconds); } else this.ui.sessionClock.textContent = "00:00";
      this.ui.waveform.querySelectorAll("i").forEach((bar, index) => { const pulse = .4 + ((Math.sin(now / 170 + index * 1.4) + 1) / 2) * (state === STATES.SPEAKING ? .6 : .22); bar.style.setProperty("--wave", String(pulse)); });
      if (this.callActive && this.turnComplete && !this.gemini.responsePending && !this.gemini.inputActive && !this.audioPlayer.isPlaying() && (state === STATES.SPEAKING || state === STATES.THINKING)) { this.stateMachine.toListening(); this.resetEmotion(); }
    }
    resetEmotion() { this.bus.emit("avatar.emotion", { emotion: "neutral" }); this.bus.emit("avatar.gesture-reset", {}); }
  }

  function collectUI() {
    const byId = (id) => document.getElementById(id);
    return {
      avatarCanvas: byId("avatarCanvas"), stageVisual: byId("stageVisual"), modelStatus: byId("modelStatus"), stageCard: byId("stageCard"), avatarStateLabel: byId("avatarStateLabel"), stageStateCopy: byId("stageStateCopy"), outputLevelValue: byId("outputLevelValue"), outputLevelBar: byId("outputLevelBar"), waveform: byId("waveform"),
      startCall: byId("startCall"), callButtonIcon: byId("callButtonIcon"), callButtonLabel: byId("callButtonLabel"), settingsButton: byId("settingsButton"), settingsDialog: byId("settingsDialog"), closeSettings: byId("closeSettings"), connectionBadge: byId("connectionBadge"), transcript: byId("transcript"), textForm: byId("textForm"), textInput: byId("textInput"), settingsForm: byId("settingsForm"), apiKey: byId("apiKey"), toggleKey: byId("toggleKey"), voice: byId("voice"), voiceLang: byId("voiceLang"), loadVoices: byId("loadVoices"), userSystemPrompt: byId("userSystemPrompt"), sessionClock: byId("sessionClock"), toastRegion: byId("toastRegion"),
      pttButton: byId("pttButton"), pttLabel: byId("pttLabel"), rundownBar: byId("rundownBar"), currentSegmentLabel: byId("currentSegmentLabel"),
    };
  }

  function loadSettings() {
    try {
      const localSaved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
      const sessionSaved = JSON.parse(sessionStorage.getItem(SETTINGS_KEY) || "null");
      const localKey = localStorage.getItem(`${SETTINGS_KEY}.apiKey`) || "";
      const sessionKey = sessionStorage.getItem(`${SETTINGS_KEY}.apiKey`) || "";
      const saved = { ...DEFAULT_USER_SETTINGS, ...(sessionSaved && typeof sessionSaved === "object" ? sessionSaved : {}), ...(localSaved && typeof localSaved === "object" ? localSaved : {}) };
      if (!saved.apiKey) saved.apiKey = localKey || sessionKey;
      return { voice: toFemaleVoice(saved), userSystemPrompt: saved.userSystemPrompt || DEFAULT_USER_SYSTEM_PROMPT, apiKey: saved.apiKey };
    } catch (_) {
      return { ...DEFAULT_USER_SETTINGS };
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => new App(), { once: true });
  else new App();
})();
