import { AVATAR_EMOTION_TOOL, createAvatarToolResponse, normalizeAvatarEmotion } from "./avatar-emotions.js";
import { AVATAR_GESTURE_TOOL, normalizeAvatarGesture } from "./avatar-gestures.js";
import { DuplicateReplyGuard } from "./duplicate-reply.js";
import { normalizeTranscript } from "./transcript.js";
import { GEMINI_LIVE_MODEL, LIVE_VOICE, buildSystemInstruction } from "./host-config.js";

const WS_BASE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const AUDIO_OUTPUT_RATE = 24000;
// Bidi 連線 120 秒沒有任何 client 訊息會被伺服器以 1008 關閉（PTT 模式下整段不說話就會發生），
// 所以超過 55 秒沒送任何訊息且目前閒置時，送一則不觸發回應的空 clientContent。
// 這些空回合會併入下一輪，因此只在真的需要時送；55 秒也讓被節流成每分鐘一次的背景分頁來得及。
const KEEPALIVE_CHECK_MS = 10000;
const KEEPALIVE_IDLE_MS = 55000;
// 環節重連會丟掉舊對話，這裡保留精簡紀錄給新 session 當記憶；上限避免塞爆 context window。
const HISTORY_MAX_ENTRIES = 30;
const HISTORY_ENTRY_CHARS = 500;
const HISTORY_TOTAL_CHARS = 3000;
const TOOL_REPLY_FALLBACK_MS = 2000; // toolCall 晚於 turnComplete 時的保底回傳
// 除錯 log：DevTools console 以「[luna」過濾。s＝第幾條 WebSocket、t＝該 socket 第幾輪。不記錄音訊內容與 API key。
function describeOutgoing(message) {
  if (message.setup) return `setup voice=${message.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName}`;
  if (message.clientContent) return `clientContent turnComplete=${message.clientContent.turnComplete}`;
  if (message.toolResponse) return "toolResponse";
  if (message.realtimeInput?.activityStart) return "activityStart";
  if (message.realtimeInput?.activityEnd) return "activityEnd";
  return "";
}
function describeIncoming(message, firstAudio) {
  const content = message.serverContent;
  const notes = [];
  if (message.setupComplete) notes.push("setupComplete");
  for (const call of message.toolCall?.functionCalls || []) notes.push(`toolCall ${call.name} id=${call.id}`);
  if (message.toolCallCancellation) notes.push(`toolCallCancellation ${message.toolCallCancellation.ids}`);
  if (firstAudio) notes.push(`audio start ${firstAudio}`);
  if (content?.interrupted) notes.push("interrupted");
  if (content?.generationComplete) notes.push("generationComplete");
  if (content?.turnComplete) notes.push("turnComplete");
  const status = content?.interactionStatus || message.interactionStatus;
  if (status) notes.push(`interactionStatus=${status}`);
  if (message.goAway) notes.push("goAway");
  if (message.error) notes.push("error");
  return notes.join(" | ");
}
class GeminiLiveClient {
  constructor(bus) {
    this.bus = bus;
    this.socket = null;
    this.config = null;
    this.ready = false;
    this.stopped = true;
    this.failures = 0;
    this.reconnectTimer = null;
    this.resumptionHandle = "";
    this.inputActive = false;
    this.responsePending = false;
    this.interactionStatus = "";
    this.turnHadTool = false;
    this.emotionUsed = false;
    this.toolQueue = [];
    this.toolTimer = null;
    this.replied = false;
    this.playbackPending = false;
    this.goAway = false;
    this.suppressAudio = false;
    this.initialContextSent = false;
    this.gestureUsed = false;
    this.turnHadAudio = false;
    this.pendingSegmentContext = "";
    this.keepaliveTimer = null;
    this.socketSeq = 0;
    this.turnSeq = 0;
    this.audioLogged = false;
    this.lastSentAt = 0;
    this.pendingNotes = []; // 尚未送進 Gemini 的現場備註；跨重連與重啟保留
    this.history = []; // { type: "segment"|"note", text }
    this.duplicateGuard = new DuplicateReplyGuard({
      // 暫扣的語音也算「已開口、回合未結束」：備註、GoAway 重連與 tool 回覆的判斷要和直接播放時一致。
      onHold: () => { this.replied = true; this.turnHadAudio = true; this.responsePending = true; },
      onReport: ({ kind, removed, chars }) => this.log(`重複回覆${removed ? "已移除" : "未移除"} kind=${kind} chars=${chars}`),
    });
    bus.on("audio.drained", () => { this.playbackPending = false; this.flushNotes(); this.reconnectWhenIdle(); });
  }
  start(config) {
    this.disconnect(false);
    this.config = { ...config };
    this.stopped = false;
    this.failures = 0;
    this.suppressAudio = false;
    this.resumptionHandle = "";
    this.initialContextSent = false;
    this.gestureUsed = false;
    this.turnHadAudio = false;
    this.connect(false);
  }
  disconnect(notify = true) {
    clearTimeout(this.setupTimer);
    this.duplicateGuard.reset();
    this.finishNote("interrupted");
    this.interactionStatus = "";
    this.turnHadTool = false;
    this.emotionUsed = false;
    this.clearToolQueue();
    this.stopped = true;
    this.stopKeepalive();
    this.pendingSegmentContext = "";
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "user hangup");
    this.ready = false;
    this.inputActive = false;
    this.responsePending = false;
    this.playbackPending = false;
    this.goAway = false;
    this.gestureUsed = false;
    if (notify) this.bus.emit("gemini.disconnected", { status: "offline" });
  }
  isConnected() { return this.ready && this.socket?.readyState === WebSocket.OPEN; }
  // 活動環節切換：乾淨結束目前連線，用全新 session 重新連線（不續傳舊對話），連上後送出該環節提示。
  switchSegment(segmentContext, label = "") {
    const text = String(segmentContext || "").trim();
    if (!this.config || this.stopped || !text || this.pendingSegmentContext || this.backupActive) return false;
    this.stopKeepalive();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "segment switch");
    this.resetSessionState();
    this.resumptionHandle = "";
    this.initialContextSent = false;
    this.failures = 0;
    this.suppressAudio = false;
    this.pendingSegmentContext = text;
    this.pendingSegmentLabel = label || text;
    this.finishNote("interrupted");
    this.bus.emit("gemini.connection-lost", {});
    this.connect(false);
    return true;
  }
  startKeepalive() {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      if (!this.isConnected() || this.inputActive || this.responsePending || this.playbackPending) return;
      if (Date.now() - this.lastSentAt < KEEPALIVE_IDLE_MS) return;
      this.send({ clientContent: { turns: [{ role: "user", parts: [{ text: " " }] }], turnComplete: false } });
    }, KEEPALIVE_CHECK_MS);
    this.keepaliveTimer?.unref?.(); // Node（測試）不要被這個計時器卡住；瀏覽器回傳數字，無此方法。
  }
  stopKeepalive() { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
  resetSessionState() {
    this.duplicateGuard.reset();
    this.interactionStatus = "";
    this.turnHadTool = false;
    this.emotionUsed = false;
    this.clearToolQueue();
    this.ready = false;
    this.inputActive = false;
    this.responsePending = false;
    this.playbackPending = false;
    this.goAway = false;
    this.gestureUsed = false;
    this.turnHadAudio = false;
  }
  connect(reconnecting) {
    if (this.stopped || !this.config) return;
    this.bus.emit("gemini.status", { status: reconnecting ? "reconnecting" : "connecting" });
    let socket;
    try { socket = new WebSocket(`${WS_BASE}?key=${encodeURIComponent(this.config.apiKey)}`); }
    catch (error) { this.fail(error); return; }
    this.socket = socket;
    clearTimeout(this.setupTimer);
    this.setupTimer = setTimeout(() => {
      if (this.socket !== socket || this.ready) return;
      this.handleClose(socket, { code: 1006 });
      socket.close();
    }, 15000);
    this.setupTimer.unref?.();
    this.socketSeq += 1;
    this.turnSeq = 1;
    this.audioLogged = false;
    this.log(`connect reconnecting=${reconnecting}`);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => { if (socket !== this.socket) return; try { const setup = this.setupMessage(); this.log(`→ ${describeOutgoing(setup)}`); socket.send(JSON.stringify(setup)); } catch (error) { this.fail(error); } };
    let messages = Promise.resolve();
    socket.onmessage = (event) => { messages = messages.then(() => this.handleRawMessage(socket, event.data)); };
    socket.onclose = (event) => this.handleClose(socket, event);
  }
  setupMessage() {
    const generationConfig = { responseModalities: ["AUDIO"] };
    generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: LIVE_VOICE } } };
    const setup = {
      model: `models/${GEMINI_LIVE_MODEL}`,
      generationConfig,
      systemInstruction: { parts: [{ text: buildSystemInstruction(this.config.userSystemPrompt) }] },
      // 手動語音活動偵測：由工作人員按住/放開按鈕決定何時送話、何時輪到 Gemini 開口，
      // 而不是讓伺服器自動偵測講話起訖（現場背景音樂與人聲很容易讓自動 VAD 誤判）。
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
      contextWindowCompression: { triggerTokens: 8000, slidingWindow: {} },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [{ functionDeclarations: [AVATAR_EMOTION_TOOL, AVATAR_GESTURE_TOOL] }],
    };
    if (!this.initialContextSent && !this.resumptionHandle) setup.historyConfig = { initialHistoryInClientContent: true };
    return { setup };
  }
  sendAudio(bytes) {
    // Never replay isolated microphone chunks into a reconnected session without their PTT markers.
    if (!this.isConnected() || !this.inputActive || !bytes?.byteLength) return;
    this.sendAudioNow(bytes);
  }
  // 按下 push-to-talk 按鈕時呼叫：手動 VAD 模式下，這個訊號開始使用者這一輪的發言。
  activityStart() {
    if (!this.isConnected() || this.inputActive) return false;
    this.inputActive = true;
    this.duplicateGuard.reset(); // 按下就算使用者輸入，不等逐字稿
    this.replied = false;
    this.finishNote("interrupted");
    this.suppressAudio = this.responsePending;
    this.playbackPending = false;
    this.bus.emit("gemini.input-start", {});
    this.send({ realtimeInput: { activityStart: {} } });
    return true;
  }
  // 放開 push-to-talk 按鈕時呼叫：這個訊號同時代表「使用者這輪講完了」，
  // Gemini 收到後才會開始生成語音回覆——這就是「按鈕決定何時輪到 Gemini 說話」的實作。
  activityEnd() {
    if (!this.inputActive) return;
    this.inputActive = false;
    if (!this.isConnected()) return;
    this.responsePending = true;
    this.send({ realtimeInput: { activityEnd: {} } });
  }
  sendText(text) {
    if (!this.isConnected() || this.inputActive || !String(text).trim()) return false;
    this.send({ clientContent: { turns: [{ role: "user", parts: [{ text: String(text).trim() }] }], turnComplete: true } });
    this.duplicateGuard.noteUserInput();
    this.suppressAudio = false;
    this.responsePending = true;
    this.replied = false;
    return true;
  }
  // 現場備註不能默默丟掉（例如得獎名單）：送不出去就排隊，連線恢復且閒置時補送。
  sendNote(text, { remember = true, id } = {}) {
    const note = String(text || "").trim();
    if (!note || this.stopped) return "rejected";
    const item = { text: note, remember, id };
    this.pendingNotes.push(item);
    this.flushNotes();
    return this.activeNote === item ? "sent" : "queued";
  }
  finishNote(status) {
    const note = this.activeNote;
    this.activeNote = null;
    if (note?.id) this.bus.emit("gemini.note", { id: note.id, status });
  }
  remember(type, text) {
    this.history.push({ type, text: String(text).slice(0, HISTORY_ENTRY_CHARS) });
    if (this.history.length > HISTORY_MAX_ENTRIES) this.history.shift();
  }
  // 現場喊停：這一輪剩下的語音與逐字稿丟棄，晚到的 tool 結果也不得讓模型接著講。
  stopSpeaking() {
    this.duplicateGuard.reset();
    this.finishNote("interrupted");
    for (const note of this.pendingNotes) {
      if (note.id) this.bus.emit("gemini.note", { id: note.id, status: "cancelled" });
    }
    this.pendingNotes = [];
    if (this.responsePending) { this.suppressAudio = true; this.replied = true; }
    this.playbackPending = false;
    this.gestureUsed = false;
    this.emotionUsed = false;
  }
  clearMemory() { this.pendingNotes = []; this.history = []; }
  recap() {
    const lines = this.history.map((entry) => `- ${entry.type === "segment" ? "進行過環節" : "現場備註"}：${entry.text}`);
    while (lines.join("\n").length > HISTORY_TOTAL_CHARS) lines.shift();
    return lines.length ? ["【本場活動先前紀錄，僅供記憶，不要主動複述或回應】", ...lines].join("\n") : "";
  }
  flushNotes() {
    if (this.pendingSegmentContext || this.responsePending || this.playbackPending || this.inputActive || this.backupActive) return;
    this.finishNote("finished");
    const note = this.pendingNotes[0];
    if (!note || !this.sendText(note.text)) return;
    this.activeNote = this.pendingNotes.shift();
    if (note.remember) this.remember("note", note.text);
    if (note.id) this.bus.emit("gemini.note", { id: note.id, status: "sent" });
    this.bus.emit("gemini.response-pending", {});
  }
  sendAudioNow(bytes) { this.send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: bytesToBase64(bytes) } } }); }
  log(text) {
    if (typeof window === "undefined") return; // Node 測試不輸出
    console.log(`[luna ${new Date().toISOString().slice(11, 23)} s${this.socketSeq} t${this.turnSeq}] ${text}`);
  }
  send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const note = describeOutgoing(message);
    if (note) this.log(`→ ${note}`);
    this.socket.send(JSON.stringify(message));
    this.lastSentAt = Date.now();
  }
  async handleRawMessage(socket, raw) {
    if (socket !== this.socket) return;
    try {
      const text = typeof raw === "string" ? raw : raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : await raw.text();
      if (socket === this.socket) this.handleMessage(socket, JSON.parse(text));
    } catch (error) { if (socket === this.socket) this.fail(error); }
  }
  // log 記錄伺服器實際送來的內容；疑似重複的語音與逐字稿由 duplicateGuard 暫扣，確認後才交給 applyMessage。
  handleMessage(socket, message) {
    if (socket !== this.socket || this.stopped) return;
    const audioPart = !this.audioLogged && message.serverContent?.modelTurn?.parts?.find((part) => part.inlineData?.mimeType?.startsWith("audio/"));
    if (audioPart) this.audioLogged = true;
    const note = describeIncoming(message, audioPart ? audioPart.inlineData.mimeType : "");
    if (note) this.log(`← ${note}`);
    const muted = Boolean(this.backupActive || this.inputActive || this.suppressAudio);
    const messages = this.duplicateGuard.process(message, { muted });
    if (message.serverContent?.turnComplete) { this.turnSeq += 1; this.audioLogged = false; }
    for (const item of messages) this.applyMessage(socket, item);
  }
  applyMessage(socket, message) {
    if (socket !== this.socket || this.stopped) return;
    if (message.setupComplete) {
      clearTimeout(this.setupTimer);
      this.ready = true;
      this.failures = 0;
      if (!this.resumptionHandle) this.sendInitialContext(socket);
      this.bus.emit("gemini.connected", { model: GEMINI_LIVE_MODEL });
      // 環節切換重連：初始情境已當成歷史送出（不會觸發回覆），這裡再送環節提示讓 Luna 開口。
      if (this.pendingSegmentContext && this.sendText(this.pendingSegmentContext)) {
        this.remember("segment", this.pendingSegmentLabel);
        this.pendingSegmentContext = "";
        this.bus.emit("gemini.segment-sent", {});
      }
      this.lastSentAt = Date.now();
      this.startKeepalive();
    }
    const update = message.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle) this.resumptionHandle = update.newHandle;
    const content = message.serverContent;
    const interactionStatus = content?.interactionStatus || message.interactionStatus;
    if (interactionStatus) {
      this.interactionStatus = interactionStatus;
      this.responsePending = interactionStatus !== "IDLE";
    }
    if (message.error) {
      this.fail(new Error(message.error.message || "Gemini Live 回傳錯誤。"));
      return;
    }
    if (content) {
      if (content.interrupted) {
        this.finishNote("interrupted");
        this.suppressAudio = false;
        this.playbackPending = false;
        this.gestureUsed = false;
        this.emotionUsed = false;
        this.turnHadTool = false;
        this.replied = false;
        this.sendToolResponses(socket, true);
        this.bus.emit("gemini.interrupted", {});
      }
      const audioParts = content.modelTurn?.parts?.filter((part) => part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/pcm")) || [];
      const playAudio = !this.backupActive && !content.interrupted && !this.inputActive && !this.suppressAudio;
      if (audioParts.length && !content.interrupted) this.replied = true;
      if (audioParts.length && playAudio) for (const part of audioParts) {
        this.turnHadAudio = true;
        this.responsePending = true;
        if (!this.playbackPending && this.activeNote?.id) this.bus.emit("gemini.note", { id: this.activeNote.id, status: "playing" });
        this.playbackPending = true;
        const rate = Number(/(?:^|;)rate=(\d+)/.exec(part.inlineData.mimeType)?.[1]) || AUDIO_OUTPUT_RATE;
        this.bus.emit("gemini.audio", { bytes: base64ToBytes(part.inlineData.data), sampleRate: rate });
      }
      const inputText = normalizeTranscript(content.inputTranscription?.text);
      const outputText = normalizeTranscript(content.outputTranscription?.text);
      if (inputText) this.bus.emit("gemini.user-transcript", inputText);
      if (outputText && playAudio) this.bus.emit("gemini.model-transcript", outputText);
      if (audioParts.length && playAudio) this.bus.emit("gemini.audio-turn", {});
      if (content.turnComplete) {
        this.suppressAudio = false;
        // A tool-only turn can precede the speech generated from its result.
        this.responsePending = this.interactionStatus === "IN_PROGRESS" || (this.turnHadTool && !this.turnHadAudio && interactionStatus !== "IDLE");
        this.bus.emit("gemini.turn-complete", {});
      }
    }
    if (message.toolCallCancellation?.ids) {
      this.toolQueue = this.toolQueue.filter(([call]) => !message.toolCallCancellation.ids.includes(call?.id));
      this.bus.emit("avatar.gesture-cancel", { ids: message.toolCallCancellation.ids });
    }
    if (message.toolCall?.functionCalls?.length) this.handleToolCalls(socket, message.toolCall.functionCalls, Boolean(content?.interrupted));
    // Gemini 3.8 常先用一個沒有語音的回合呼叫 tool，等 toolResponse 後才在下一個回合開口；
    // 這種回合結束時不能清掉待播動作，否則動作會在語音開始前就被丟棄（仍有 8 秒逾時保護）。
    if (content?.turnComplete) {
      this.sendToolResponses(socket);
      if (!this.responsePending) { this.gestureUsed = false; this.emotionUsed = false; }
      if (this.turnHadAudio) this.bus.emit("avatar.gesture-turn-complete", {});
      this.turnHadAudio = false;
      this.turnHadTool = false;
    }
    if (interactionStatus === "IDLE" && !content?.turnComplete && !message.toolCall) {
      this.gestureUsed = false;
      this.emotionUsed = false;
      this.turnHadTool = false;
      this.bus.emit("gemini.turn-complete", {});
    }
    if (message.goAway) this.goAway = true;
    this.flushNotes();
    this.reconnectWhenIdle();
  }
  reconnectWhenIdle() {
    // GoAway is advance notice, not an instruction to cut off the current sentence.
    if (this.goAway && !this.inputActive && !this.responsePending && !this.playbackPending) {
      this.goAway = false;
      this.socket?.close(1000, "reconnect between turns");
    }
  }
  sendInitialContext(socket) {
    if (this.initialContextSent) return true;
    const text = [String(this.config?.sessionContext || "").trim(), this.recap()].filter(Boolean).join("\n\n");
    if (!text || socket?.readyState !== 1) return false;
    try {
      const message = { clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } };
      this.log(`→ ${describeOutgoing(message)}`);
      socket.send(JSON.stringify(message));
      this.initialContextSent = true;
      this.bus.emit("gemini.session-context-sent", {});
      return true;
    } catch (error) {
      this.bus.emit("gemini.error", error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }
  handleToolCalls(socket, calls, interrupted = false) {
    // 同一則 toolCall 的結果合併回傳，減少模型接收結果後重複接話的機會。
    const responses = [];
    for (const call of calls) {
      let result;
      if (call?.name === AVATAR_GESTURE_TOOL.name) {
        let args = call.args;
        if (typeof args === "string") { try { args = JSON.parse(args); } catch (_) { args = null; } }
        result = normalizeAvatarGesture(args);
        if (interrupted) result = { ok: false, error: "The response was interrupted; the gesture was cancelled." };
        else if (result.ok && this.gestureUsed) result = { ok: false, error: "At most one Avatar gesture is allowed per response." };
        if (result.ok) {
          const request = { gesture: result.gesture, id: call.id, accepted: false };
          this.bus.emit("avatar.gesture", request);
          if (request.accepted) {
            this.gestureUsed = true;
            result.result = "queued";
          } else result = { ok: false, error: "Avatar is not ready or another gesture is still queued or playing." };
        }
        responses.push([call, result]);
        continue;
      }
      if (call?.name !== AVATAR_EMOTION_TOOL.name) {
        result = { ok: false, error: `不支援的 Avatar tool：${String(call?.name || "")}。` };
      } else {
        let args = call.args;
        if (typeof args === "string") {
          try { args = JSON.parse(args); } catch (_) { args = null; }
        }
        result = normalizeAvatarEmotion(args);
      }
      if (result.ok && interrupted) result = { ok: false, error: "The response was interrupted; the emotion was cancelled." };
      if (result.ok && this.emotionUsed) result = { ok: false, error: "每個回覆最多套用一個 Avatar emotion。" };
      if (result.ok) {
        this.emotionUsed = true;
        this.bus.emit("gemini.avatar-emotion", { emotion: result.emotion });
      }
      responses.push([call, result]);
    }
    if (!responses.length) return;
    this.toolQueue.push(...responses);
    this.responsePending = true;
    this.turnHadTool = true;
    this.bus.emit("gemini.response-pending", {});
    if (interrupted) this.sendToolResponses(socket, true);
    else if (!this.toolTimer) {
      this.toolTimer = setTimeout(() => { this.sendToolResponses(this.socket); this.reconnectWhenIdle(); }, TOOL_REPLY_FALLBACK_MS);
      this.toolTimer?.unref?.();
    }
  }
  clearToolQueue() {
    clearTimeout(this.toolTimer);
    this.toolTimer = null;
    this.toolQueue = [];
    this.replied = false;
  }
  // 每一則非 SILENT 的 toolResponse 都會讓 gemini-4-live 再講一輪，分次回傳就會重複回應。
  // 所以等該輪 turnComplete 後一次回傳；本次觸發已經講過話（或被打斷）就用 SILENT，不再接話。
  sendToolResponses(socket, interrupted = false) {
    clearTimeout(this.toolTimer);
    this.toolTimer = null;
    const responses = this.toolQueue;
    const silent = interrupted || this.replied || this.inputActive;
    this.toolQueue = [];
    if (!responses.length) return;
    if (socket !== this.socket || !this.ready || socket?.readyState !== 1) {
      this.bus.emit("gemini.error", new Error("工具結果未送出：連線未就緒或已關閉。"));
      return;
    }
    const functionResponses = responses.map(([call, result]) => {
      const response = createAvatarToolResponse(call, result).toolResponse.functionResponses[0];
      return silent ? { ...response, scheduling: "SILENT" } : response; // scheduling 必須與 response 同層才有效
    });
    this.log(`→ ${describeOutgoing({ toolResponse: { functionResponses } })}`);
    socket.send(JSON.stringify({ toolResponse: { functionResponses } }));
    if (silent && !this.turnHadAudio) this.responsePending = false;
  }
  handleClose(socket, event) {
    if (socket !== this.socket || this.stopped) return;
    clearTimeout(this.setupTimer);
    this.finishNote("interrupted");
    this.log(`close code=${event.code}`);
    this.stopKeepalive();
    this.resetSessionState();
    this.socket = null;
    this.suppressAudio = false;
    if (!this.resumptionHandle) this.initialContextSent = false;
    this.bus.emit("gemini.connection-lost", {});
    // 閒置逾時是預期內的伺服器行為，不算連線失敗，也不消耗 3 次重試額度。
    if (event.code === 1008 && /inactivity/i.test(event.reason || "")) {
      this.bus.emit("gemini.status", { status: "reconnecting", retryIn: 500 });
      this.reconnectTimer = setTimeout(() => this.connect(true), 500);
      return;
    }
    this.failures += 1;
    if (this.failures >= 3) { this.bus.emit("gemini.status", { status: "failed" }); this.bus.emit("gemini.error", new Error(`Gemini 連線已中斷（${event.code || "無狀態碼"}）。請檢查網路、模型與 API key。`)); return; }
    const delay = [1000, 2500, 5000][this.failures - 1];
    this.bus.emit("gemini.status", { status: "reconnecting", retryIn: delay });
    this.reconnectTimer = setTimeout(() => this.connect(true), delay);
  }
  fail(error) {
    this.disconnect(false);
    this.bus.emit("gemini.connection-lost", {});
    this.bus.emit("gemini.status", { status: "failed" });
    this.bus.emit("gemini.error", error instanceof Error ? error : new Error(String(error)));
  }
}

function base64ToBytes(base64) { const binary = atob(base64); const bytes = new Uint8Array(binary.length); for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index); return bytes; }
function bytesToBase64(bytes) { let binary = ""; const chunkSize = 0x8000; for (let offset = 0; offset < bytes.length; offset += chunkSize) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)); return btoa(binary); }

export { GeminiLiveClient };
