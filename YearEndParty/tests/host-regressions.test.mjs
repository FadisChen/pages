import { LunaAvatarController, LUNA_SPRITE_KEYS } from "../luna-avatar-controller.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as emotions from "../avatar-emotions.js";
import * as gestures from "../avatar-gestures.js";
import * as transcript from "../transcript.js";

const root = new URL("../", import.meta.url);
const shared = {};
for (const name of ["live-session.js", "audio-player.js", "microphone.js", "host-config.js", "webrtc-link.js", "show-config.js", "voice-list.js"]) {
  Object.assign(shared, await import(new URL(name, root)));
}

const stripImports = source => source.replace(/^import[\s\S]*?;\r?\n/gm, "");
// Exercise the page's real event wiring without rendering a canvas.
function loadPage(name, extra = {}) {
  const scene = stripImports(readFileSync(new URL("avatar-scene.js", root), "utf8")).replace(/^export .*$/m, "");
  let source = stripImports(readFileSync(new URL(name, root), "utf8"));
  source = source.replace(/  if \(document.readyState[\s\S]*$/, "globalThis.page = { PeerLink: typeof PeerLink === 'undefined' ? null : PeerLink, App, EventBus, GeminiLiveClient, GeminiAudioPlayer };\n})();");
  const context = vm.createContext({ ...emotions, ...gestures, ...transcript, ...shared,
    document: { addEventListener() {} }, window: { addEventListener() {} }, WebSocket: { OPEN: 1 },
    setTimeout, clearTimeout, performance, Uint8Array, ArrayBuffer, DataView, atob, btoa, ...extra,
  });
  vm.runInContext(scene + source, context, { filename: name });
  return context.page;
}

function fixture(name) {
  const { App, EventBus, GeminiLiveClient } = loadPage(name);
  const bus = new EventBus();
  const played = [], sent = [];
  let stops = 0;
  const element = { addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {} };
  const app = Object.assign(Object.create(App.prototype), {
    bus, receipts: new Map(), ui: new Proxy({}, { get: () => element }), callActive: true, pttActive: false,
    stateMachine: { toThinking() {}, toListening() {}, toSpeaking() {}, transition() {}, toIdle() {} },
    audioPlayer: { enqueue: (bytes) => played.push(...bytes), stop: () => stops++, getContext: () => ({}) },
    lipSync: { reset() {} }, transcript: { add() {}, clearPartial() {} },
    mic: { stop: async () => {}, end() {} }, updateCallButton() {},
    peerLink: { send() {} }, showError() {}, showToast() {}, setConnectionStatus() {},
  });
  bus.on("avatar.gesture", request => { request.accepted = true; });
  const client = new GeminiLiveClient(bus);
  const socket = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), close() {} };
  Object.assign(client, { socket, ready: true, stopped: false, config: { voice: "Aoede" } });
  const flush = () => client.sendToolResponses(client.socket);
  app.gemini = client;
  app.bindEvents();
  return { app, client, socket, played, sent, flush, stops: () => stops };
}

const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQA=" } }] } };
const toolCall = { functionCalls: [{ id: "emotion-1", name: "set_avatar_emotion", args: { emotion: "happy" } }] };
const gestureCall = gesture => ({ functionCalls: [{ id: `gesture-${gesture}`, name: "play_avatar_gesture", args: { gesture } }] });

test("host instructions describe every supported gesture", () => {
  const instruction = shared.buildSystemInstruction();
  assert.match(instruction, /Luna/);
  for (const text of [instruction, gestures.AVATAR_GESTURE_TOOL.description]) {
    assert.doesNotMatch(text, /wave|present|salute|shrug|hand_on_chest/);
  }
  for (const gesture of gestures.AVATAR_GESTURES) {
    assert.ok(instruction.includes(gesture), `${gesture} should be available to the host`);
  }
});

test("Gemini Live 4 setup omits thinking config and enables async tools", () => {
  const client = new shared.GeminiLiveClient({ on() {} });
  client.config = { voice: "Aoede", thinking: "HIGH" };
  const setup = client.setupMessage().setup;
  assert.equal(setup.model, "models/gemini-4-live");
  assert.equal(setup.generationConfig.thinkingConfig, undefined);
  assert.equal(setup.proactivity, undefined);
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  assert.deepEqual(setup.tools[0].functionDeclarations.map(tool => ({ name: tool.name, behavior: tool.behavior })), [
    { name: "set_avatar_emotion", behavior: "NON_BLOCKING" },
    { name: "play_avatar_gesture", behavior: "NON_BLOCKING" },
  ]);
});

for (const page of ["app.js", "stage.js"]) {
  test(`${page}: emotion limits span separate messages and reset after completion`, () => {
    const f = fixture(page), applied = [];
    f.app.bus.on("gemini.avatar-emotion", value => applied.push(value));
    f.client.handleMessage(f.socket, { toolCall });
    f.client.handleMessage(f.socket, { toolCall: { functionCalls: [{ ...toolCall.functionCalls[0], id: "emotion-2" }] } });
    assert.equal(applied.length, 1);
    f.flush();
    assert.ok(f.sent.at(-1).toolResponse.functionResponses.at(-1).response.error);
    f.client.handleMessage(f.socket, { serverContent: { ...audio, turnComplete: true } });
    f.client.handleMessage(f.socket, { toolCall });
    assert.equal(applied.length, 2);
  });

  test(`${page}: rejected gestures report errors and allow a later retry`, () => {
    const f = fixture(page);
    const controller = makeAvatar(f.app.bus);
    const player = controller.gestures;
    f.client.handleMessage(f.socket, { toolCall: gestureCall("tilt_head") });
    f.flush();
    assert.ok(f.sent.at(-1).toolResponse.functionResponses[0].response.error);
    controller.loaded = true;
    player.queue("bow", "previous");
    f.client.handleMessage(f.socket, { toolCall: gestureCall("tilt_head") });
    f.flush();
    assert.ok(f.sent.at(-1).toolResponse.functionResponses[0].response.error);
    player.reset(true);
    f.client.handleMessage(f.socket, { toolCall: gestureCall("tilt_head") });
    f.flush();
    assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].response.result, "queued");
    assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].scheduling, undefined);
  });

  test(`${page}: silent completion leaves thinking but pending tools and playback do not`, () => {
    const f = fixture(page);
    let state = "thinking", playing = false;
    f.app.stateMachine.getState = () => state;
    f.app.stateMachine.toListening = () => { state = "listening"; };
    f.app.audioPlayer.isPlaying = () => playing;
    f.app.avatar = { outputLevel: 0 };
    const element = { dataset: {}, style: {}, querySelectorAll: () => [] };
    f.app.ui = new Proxy({}, { get: () => element });
    f.client.handleMessage(f.socket, { toolCall: gestureCall("tilt_head") });
    f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
    f.app.updateUI(0);
    assert.equal(state, "thinking");
    f.client.handleMessage(f.socket, { serverContent: { turnComplete: true, interactionStatus: "IDLE" } });
    playing = true;
    f.app.updateUI(0);
    assert.equal(state, "thinking");
    playing = false;
    f.app.updateUI(0);
    assert.equal(state, "listening");
  });

  test(`${page}: gesture tool is registered, emitted once, and does not stop speech`, () => {
    const f = fixture(page);
    const events = [];
    f.app.bus.on("avatar.gesture", ({ gesture, id }) => events.push({ gesture, id }));
    const setupTools = f.client.setupMessage().setup.tools[0].functionDeclarations.map(tool => tool.name);
    assert.deepEqual(setupTools, ["set_avatar_emotion", "play_avatar_gesture"]);
    f.client.handleMessage(f.socket, { serverContent: audio, toolCall: gestureCall("tilt_head") });
    assert.deepEqual(events, [{ gesture: "tilt_head", id: "gesture-tilt_head" }]);
    assert.equal(f.stops(), 0);
    f.flush();
    assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].response.result, "queued");
    assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].scheduling, "SILENT");
    f.client.handleMessage(f.socket, { toolCall: gestureCall("nod") });
    f.flush();
    assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].response.error, "At most one Avatar gesture is allowed per response.");
    f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
    f.client.handleMessage(f.socket, { toolCall: gestureCall("nod") });
    assert.equal(events.at(-1).gesture, "nod");
  });

  test(`${page}: calls in one toolCall are answered in a single toolResponse`, () => {
    const f = fixture(page);
    f.client.handleMessage(f.socket, { toolCall: { functionCalls: [...gestureCall("bow").functionCalls, ...toolCall.functionCalls] } });
    f.flush();
    const responses = f.sent.filter(x => x.toolResponse);
    assert.equal(responses.length, 1);
    assert.deepEqual(responses[0].toolResponse.functionResponses.map(r => r.name), ["play_avatar_gesture", "set_avatar_emotion"]);
  });

  test(`${page}: a tool-only turn keeps the queued gesture for the speech that follows`, () => {
    const f = fixture(page);
    let finished = 0;
    f.app.bus.on("avatar.gesture-turn-complete", () => finished++);
    f.client.handleMessage(f.socket, { toolCall: gestureCall("bow") });
    f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
    assert.equal(finished, 0);
    f.client.handleMessage(f.socket, { serverContent: audio });
    f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
    assert.equal(finished, 1);
  });

  test(`${page}: interrupted or cancelled gesture calls cannot survive the response`, () => {
    const f = fixture(page);
    const events = [];
    const player = new gestures.AvatarGesturePlayer();
    f.app.bus.on("avatar.gesture", ({ gesture, id }) => events.push({ gesture, id }));
    f.app.bus.on("avatar.gesture", event => player.queue(event.gesture, event.id));
    f.app.bus.on("avatar.gesture-cancel", ({ ids }) => player.cancel(ids));
    f.client.handleMessage(f.socket, { serverContent: { interrupted: true }, toolCall: gestureCall("tilt_head") });
    assert.deepEqual(events, []);
    assert.match(f.sent.at(-1).toolResponse.functionResponses[0].response.error, /interrupted/i);
    f.client.handleMessage(f.socket, { toolCall: gestureCall("nod") });
    f.client.handleMessage(f.socket, { toolCallCancellation: { ids: ["gesture-nod"] } });
    assert.deepEqual(events, [{ gesture: "nod", id: "gesture-nod" }]);
    assert.equal(player.pending, null);
  });
}

for (const page of ["app.js", "stage.js"]) {
  test(`${page}: an emotion tool must not cut off already queued speech`, () => {
    const f = fixture(page);
    f.client.handleMessage(f.socket, { serverContent: audio });
    f.client.handleMessage(f.socket, { toolCall });
    assert.equal(f.stops(), 0);
    f.flush();
    assert.equal(f.sent.filter(x => x.toolResponse).length, 1);
  });

  test(`${page}: audio delivered alongside an emotion tool is played once`, () => {
    const f = fixture(page);
    f.client.handleMessage(f.socket, { serverContent: audio, toolCall });
    assert.deepEqual(f.played, [1, 0]);
    assert.equal(f.stops(), 0);
  });

  test(`${page}: a delayed Blob from a replaced socket cannot replay speech`, async () => {
    const f = fixture(page);
    let decode;
    const pending = f.client.handleRawMessage(f.socket, { text: () => new Promise(resolve => { decode = resolve; }) });
    f.client.socket = { readyState: 1, send() {} };
    decode(JSON.stringify({ serverContent: audio }));
    await pending;
    assert.deepEqual(f.played, []);
  });
}

test("separate tool calls are answered once, after the turn completes", () => {
  const f = fixture("stage.js");
  const replies = () => f.sent.filter(x => x.toolResponse).map(x => x.toolResponse.functionResponses);
  f.client.sendText("環節提示");
  f.client.handleMessage(f.socket, { toolCall: gestureCall("tilt_head") });
  f.client.handleMessage(f.socket, { toolCall });
  assert.equal(replies().length, 0);
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(replies().length, 1);
  assert.equal(replies()[0].length, 2);
  assert.ok(replies()[0].every(r => r.scheduling === undefined)); // 尚未開口，要讓模型接著講
  f.client.handleMessage(f.socket, { serverContent: { ...audio, turnComplete: true } });
  f.client.handleMessage(f.socket, { toolCall });
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(replies()[1][0].scheduling, "SILENT"); // 已講過，晚到的 tool 不得再觸發語音
  assert.equal(f.client.responsePending, false);
});

test("remote PTT: delayed media tail is not lost when release arrives first", () => {
  const f = fixture("stage.js");
  const frames = [new Uint8Array([1, 0]), new Uint8Array([2, 0])];
  // Source-side framing puts the final samples before release on one ordered channel.
  f.app.handlePeerData({ type: "ptt", active: true });
  for (const bytes of frames) f.app.handlePeerData({ type: "audio", bytes });
  f.app.handlePeerData({ type: "ptt", active: false });
  const pcm = f.sent.flatMap(x => x.realtimeInput?.audio ? [...Buffer.from(x.realtimeInput.audio.data, "base64")] : []);
  assert.deepEqual(pcm, [1, 0, 2, 0]);
  assert.ok(f.sent.at(-1).realtimeInput.activityEnd);
});

function captureUtterance(rate, samples) {
  const messages = [];
  let Processor;
  const context = vm.createContext({ sampleRate: rate, Uint8Array, DataView,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: message => messages.push(message) }; } },
    registerProcessor: (_, type) => { Processor = type; },
  });
  vm.runInContext(readFileSync(new URL("pcm-capture.worklet.js", root), "utf8"), context);
  const processor = new Processor();
  processor.process([[new Float32Array(128).fill(1)]]); // No audio outside PTT.
  assert.equal(messages.length, 0);
  processor.port.onmessage({ data: { type: "start" } });
  for (let i = 0; i < samples.length; i += 128) processor.process([[samples.subarray(i, i + 128)]]);
  processor.port.onmessage({ data: { type: "end" } });
  processor.port.onmessage({ data: { type: "end" } }); // Duplicate release is harmless.
  processor.process([[new Float32Array(128).fill(1)]]);
  return messages;
}

for (const rate of [16000, 44100, 48000]) {
  test(`capture at ${rate} Hz preserves the last partial frame and PTT order`, () => {
    const messages = captureUtterance(rate, new Float32Array(rate / 20).fill(.5));
    assert.equal(messages[0].type, "ptt");
    assert.equal(messages[0].active, true);
    assert.equal(messages.at(-1).type, "ptt");
    assert.equal(messages.at(-1).active, false);
    const frames = messages.slice(1, -1);
    assert.ok(frames.every(frame => frame.type === "audio"));
    assert.deepEqual(frames.map(frame => frame.bytes.length), [640, 640, 320]);
    const view = new DataView(frames.at(-1).bytes.buffer);
    assert.equal(view.getInt16(318, true), 16383);
  });
}

test("one captured utterance reaches Gemini byte-for-byte through the remote page", () => {
  const f = fixture("stage.js");
  const messages = captureUtterance(44100, Float32Array.from({ length: 2205 }, (_, i) => Math.sin(i * .03)));
  for (const message of messages) f.app.handlePeerData(message);
  const sentFrames = f.sent.filter(x => x.realtimeInput?.audio).map(x => Buffer.from(x.realtimeInput.audio.data, "base64"));
  const capturedFrames = messages.filter(x => x.type === "audio").map(x => Buffer.from(x.bytes));
  assert.deepEqual(Buffer.concat(sentFrames), Buffer.concat(capturedFrames));
  assert.equal(f.sent.length, messages.length);
});

test("offline microphone frames are discarded and cannot leak into the next session", () => {
  const f = fixture("stage.js");
  f.client.activityStart();
  f.client.ready = false;
  f.client.sendAudio(new Uint8Array([1, 0]));
  f.client.activityEnd();
  f.client.ready = true;
  f.client.handleMessage(f.socket, { setupComplete: {} });
  f.client.sendAudio(new Uint8Array([2, 0]));
  assert.equal(f.sent.filter(x => x.realtimeInput?.audio).length, 0);
});

test("GoAway waits for both turn completion and actual playback drain", () => {
  const f = fixture("stage.js");
  let closes = 0;
  f.socket.close = () => closes++;
  f.client.handleMessage(f.socket, { serverContent: audio });
  f.client.handleMessage(f.socket, { goAway: { timeLeft: "30s" } });
  assert.equal(closes, 0);
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(closes, 0);
  f.app.bus.emit("audio.drained", {});
  assert.equal(closes, 1);
});

for (const toolBeforeComplete of [true, false]) {
  test(`GoAway waits for tool follow-up speech (tool first: ${toolBeforeComplete})`, () => {
    const f = fixture("stage.js");
    let closes = 0;
    f.socket.close = () => closes++;
    const tool = { toolCall }, complete = { serverContent: { turnComplete: true } };
    for (const message of toolBeforeComplete ? [tool, complete] : [complete, tool]) f.client.handleMessage(f.socket, message);
    f.client.handleMessage(f.socket, { goAway: { timeLeft: "30s" } });
    assert.equal(closes, 0);
    f.client.handleMessage(f.socket, { serverContent: { ...audio, turnComplete: true } });
    assert.equal(closes, 0);
    f.app.bus.emit("audio.drained", {});
    assert.equal(closes, 1);
  });
}

test("interaction status survives omitted fields and blocks reconnect until IDLE", () => {
  const f = fixture("stage.js");
  let closes = 0;
  f.socket.close = () => closes++;
  f.client.handleMessage(f.socket, { interactionStatus: "IN_PROGRESS" });
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  f.client.handleMessage(f.socket, { goAway: { timeLeft: "30s" } });
  assert.equal(closes, 0);
  f.client.handleMessage(f.socket, { serverContent: { interactionStatus: "IDLE", turnComplete: true } });
  assert.equal(closes, 1);
  f.client.disconnect(false);
  assert.equal(f.client.interactionStatus, "");
});

test("segment switch reconnects with a fresh session and then sends the segment prompt", () => {
  const f = fixture("stage.js"), closes = [], lost = [], connects = [];
  f.client.connect = (reconnecting) => connects.push(reconnecting);
  f.socket.close = (code, reason) => closes.push([code, reason]);
  f.app.bus.on("gemini.connection-lost", () => lost.push(1));
  Object.assign(f.client, { resumptionHandle: "old-handle", initialContextSent: true, failures: 2, responsePending: true, inputActive: true });
  f.client.config.sessionContext = "環境資訊";
  assert.equal(f.client.switchSegment("  [環節切換] 抽獎  "), true);
  assert.deepEqual(closes, [[1000, "segment switch"]]);
  assert.equal(lost.length, 1);
  assert.deepEqual(connects, [false]);
  assert.equal(f.client.resumptionHandle, "");
  assert.equal(f.client.failures, 0);
  assert.equal(f.client.responsePending, false);
  assert.equal(f.client.inputActive, false);
  const next = { readyState: 1, send: raw => f.sent.push(JSON.parse(raw)), close() {} };
  f.client.socket = next;
  const before = f.sent.length;
  f.client.handleMessage(next, { setupComplete: {} });
  const turns = f.sent.slice(before).map(x => x.clientContent);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turns[0].parts[0].text, "環境資訊");
  assert.equal(turns[1].turns[0].parts[0].text, "[環節切換] 抽獎");
  assert.equal(turns[1].turnComplete, true);
  assert.equal(f.client.pendingSegmentContext, "");
  f.client.disconnect(false);
});

test("segment switch is refused without an active session or prompt", () => {
  const f = fixture("stage.js");
  f.client.connect = () => {};
  assert.equal(f.client.switchSegment("   "), false);
  f.client.stopped = true;
  assert.equal(f.client.switchSegment("x"), false);
});

test("a pending segment prompt survives a failed first connection attempt", () => {
  const f = fixture("stage.js");
  f.client.connect = () => {};
  f.client.switchSegment("[環節切換] 尾聲");
  const dead = { readyState: 3, send() {}, close() {} };
  f.client.socket = dead;
  f.client.handleClose(dead, { code: 1006, reason: "" });
  assert.equal(f.client.pendingSegmentContext, "[環節切換] 尾聲");
  f.client.disconnect(false);
});

test("client inactivity close reconnects without using a failure retry", () => {
  const f = fixture("stage.js"), statuses = [];
  f.app.bus.on("gemini.status", s => statuses.push(s));
  f.client.connect = () => {};
  f.client.failures = 2;
  f.client.handleClose(f.socket, { code: 1008, reason: "Session closed due to client inactivity." });
  assert.equal(f.client.failures, 2);
  assert.equal(statuses.at(-1).status, "reconnecting");
  assert.ok(f.client.reconnectTimer);
  f.client.disconnect(false);
  const g = fixture("stage.js");
  g.client.connect = () => {};
  g.client.handleClose(g.socket, { code: 1008, reason: "Policy" });
  assert.equal(g.client.failures, 1);
  g.client.disconnect(false);
});

test("keepalive sends a non-triggering empty turn only while idle and connected", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture("stage.js");
  f.client.startKeepalive();
  t.mock.timers.tick(30000);
  const last = f.sent.at(-1);
  assert.equal(last.clientContent.turnComplete, false);
  assert.equal(last.clientContent.turns[0].role, "user");
  const count = f.sent.length;
  f.client.inputActive = true;
  t.mock.timers.tick(30000);
  assert.equal(f.sent.length, count);
  f.client.inputActive = false;
  f.client.stopKeepalive();
  t.mock.timers.tick(60000);
  assert.equal(f.sent.length, count);
});

for (const page of ["app.js", "stage.js"]) {
  test(`${page}: segment switch reconnects instead of sending text`, () => {
    const f = fixture(page), sent = [], calls = [];
    f.app.peerLink.send = message => sent.push(message);
    f.app.ui = new Proxy({}, { get: () => ({ textContent: "", querySelectorAll: () => [] }) });
    f.app.addSystem = () => {};
    f.client.switchSegment = text => { calls.push(text); return true; };
    f.app.activateSegment({ id: "lucky_draw", label: "抽獎", context: "[環節切換] 抽獎" });
    assert.deepEqual(calls, ["[環節切換] 抽獎"]);
    if (page === "stage.js") assert.deepEqual({ ...sent.at(-1) }, { type: "segment-ack", status: "switching", id: "lucky_draw" });
    f.app.callActive = false;
    f.app.activateSegment({ id: "closing", label: "尾聲", context: "x" });
    assert.equal(calls.length, 1);
  });
}

test("tool results are not sent to a replaced socket", () => {
  const f = fixture("stage.js"), errors = [];
  f.app.bus.on("gemini.error", error => errors.push(error.message));
  f.client.socket = { readyState: 1, send() {} };
  f.client.toolQueue.push([toolCall.functionCalls[0], { ok: true }]);
  f.client.sendToolResponses(f.socket);
  assert.equal(f.sent.length, 0);
  assert.match(errors[0], /工具結果未送出/);
});

test("voice choice is pinned for the session and defaults to aoede when empty", () => {
  const f = fixture("stage.js");
  f.client.connect = () => {};
  f.socket.close = () => {};
  const config = { voice: "Aoede" };
  f.client.start(config);
  config.voice = "Puck";
  const voice = () => f.client.setupMessage().setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
  assert.equal(voice(), "Aoede");
  f.client.resumptionHandle = "resume-same-session";
  assert.equal(voice(), "Aoede");
  f.client.start({ voice: " " });
  assert.equal(voice(), "aoede");
});

test("short packet jitter does not introduce gaps between scheduled audio chunks", () => {
  const { GeminiAudioPlayer, EventBus } = loadPage("app.js");
  const starts = [];
  const player = new GeminiAudioPlayer(new EventBus());
  player.outputGain = {};
  player.context = {
    currentTime: 0,
    createBuffer: (_, count, rate) => ({ duration: count / rate, getChannelData: () => new Float32Array(count) }),
    createBufferSource: () => ({ connect() {}, start: at => starts.push(at) }),
  };
  for (const arrival of [0, .14, .23]) {
    player.context.currentTime = arrival;
    player.enqueue(new Uint8Array(4800), 24000);
  }
  assert.deepEqual(starts, [.12, .22, .32]);
});

for (const page of ["app.js", "stage.js"]) {
  test(`${page}: disposing while loading ignores late sprites`, async t => {
    const f = fixture(page);
    const controller = makeAvatar(f.app.bus);
    t.after(() => { delete globalThis.Image; });
    globalThis.Image = class { async decode() {} };
    const pending = controller.load();
    controller.dispose();
    assert.equal(await pending, false);
    assert.equal(controller.loaded, false);
    assert.equal(controller.sprites.size, 0);
  });

  test(`${page}: final failure resets the call and PTT`, async () => {
    const f = fixture(page);
    let stops = 0, active;
    f.app.mic = { stop: async () => stops++, end() {} };
    f.app.updateCallButton = value => { active = value; };
    f.app.pttActive = true;
    f.client.fail(new Error("failed"));
    await Promise.resolve();
    assert.equal(f.app.callActive, false);
    assert.equal(f.app.pttActive, false);
    assert.equal(active, false);
    if (page === "app.js") assert.equal(stops, 1);
  });
  test(`${page}: reconnecting preserves the call`, () => {
    const f = fixture(page);
    f.app.bus.emit("gemini.status", { status: "reconnecting" });
    assert.equal(f.app.callActive, true);
  });
}

test("single-page call cleanup cannot overwrite the next call", async () => {
  const f = fixture("app.js");
  let finish, active;
  f.app.mic = { stop: () => new Promise(resolve => { finish = resolve; }) };
  f.app.updateCallButton = value => { active = value; };
  const pending = f.app.abortCall();
  f.app.callActive = true;
  f.app.sessionStartedAt = 123;
  active = true;
  finish();
  await pending;
  assert.equal(active, true);
  assert.equal(f.app.sessionStartedAt, 123);
});

test("cancelled microphone startup cannot overwrite a newer context", async () => {
  const { MicrophoneInput } = shared;
  let resolveOld;
  const oldContext = {};
  const newContext = { audioWorklet: { addModule: () => new Promise(() => {}) } };
  let calls = 0;
  const mic = new MicrophoneInput({ ensureContext: () => ++calls === 1 ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(newContext) });
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(() => {}) } } });
  try {
    const pending = mic.start(() => {});
    await mic.stop();
    mic.start(() => {});
    await Promise.resolve();
    resolveOld(oldContext);
    await pending;
    assert.equal(mic.context, newContext);
    await mic.stop();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  }
});

test("stage failure notifies the operator and keeps its pairing available", () => {
  const f = fixture("stage.js");
  const messages = [];
  const peerLink = { send: message => messages.push(message) };
  f.app.peerLink = peerLink;
  f.app.ui.connectionBadge.dataset = {};
  f.app.setConnectionStatus = Object.getPrototypeOf(f.app).setConnectionStatus;
  f.client.fail(new Error("failed"));
  assert.equal(messages.at(-1).type, "connection");
  assert.equal(messages.at(-1).status, "failed");
  assert.equal(f.app.peerLink, peerLink);
  assert.equal(f.app.callActive, false);
});

test("stage uses the loaded JSON rundown and syncs it to the operator", () => {
  const f = fixture("stage.js");
  const messages = [];
  f.app.showConfig = { schemaVersion: 1, segments: [{ id: "custom", label: "自訂環節", context: "請宣布自訂環節開始。" }] };
  f.app.showConfigReady = true;
  f.app.currentSegmentId = "";
  f.app.peerLink = { send: message => messages.push(message) };
  f.app.sendRundownSync();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "rundown-sync");
  assert.equal(messages[0].schemaVersion, 1);
  assert.equal(messages[0].currentId, "");
  assert.equal(messages[0].segments[0].id, "custom");
  assert.equal(messages[0].segments[0].context, "請宣布自訂環節開始。");

  f.app.callActive = true;
  const switched = [];
  f.client.switchSegment = text => { switched.push(text); return true; };
  f.app.handlePeerData({ type: "segment", id: "custom" });
  assert.deepEqual(switched, ["請宣布自訂環節開始。"]);
  assert.equal(f.app.currentSegmentId, "");
  f.app.bus.emit("gemini.segment-sent", {});
  assert.equal(f.app.currentSegmentId, "custom");
  assert.equal(messages.at(-1).status, "sent");
  assert.equal(messages.at(-1).type, "segment-ack");
});

test("leaving picture-in-picture moves the existing scene without stopping speech", () => {
  const f = fixture("stage.js");
  const visual = {};
  let moved, resized = 0, loops = 0;
  f.app.ui = { stageVisual: visual };
  f.app.pipWindow = {};
  f.app.pipPlaceholder = { parentNode: {}, replaceWith: node => { moved = node; } };
  const avatar = { resize: () => resized++, dispose() { assert.fail("PiP must retain the scene"); } };
  f.app.avatar = avatar;
  f.app.startRenderLoop = () => loops++;
  f.app.updatePipButton = () => {};
  f.app.exitPip();
  assert.equal(moved, visual);
  assert.equal(f.app.avatar, avatar);
  assert.equal(f.app.callActive, true);
  assert.equal(f.stops(), 0);
  assert.equal(resized, 1);
  assert.equal(loops, 1);
  assert.equal(f.app.pipWindow, null);
});

test("a note sent while reconnecting is queued and delivered after the segment prompt", () => {
  const f = fixture("stage.js"), acks = [];
  f.app.peerLink.send = message => acks.push(message);
  f.client.connect = () => {};
  f.client.switchSegment("[環節切換] 抽獎");
  f.app.handlePeerData({ type: "note", text: "得獎者：小明" });
  assert.equal(acks.at(-1).status, "queued");
  const next = { readyState: 1, send: raw => f.sent.push(JSON.parse(raw)), close() {} };
  f.client.socket = next;
  f.client.handleMessage(next, { setupComplete: {} });
  assert.equal(f.sent.at(-1).clientContent.turns[0].parts[0].text, "[環節切換] 抽獎");
  assert.equal(f.client.pendingNotes.length, 1);
  f.client.handleMessage(next, { serverContent: { turnComplete: true } });
  assert.equal(f.sent.at(-1).clientContent.turns[0].parts[0].text, "得獎者：小明");
  assert.equal(f.client.pendingNotes.length, 0);
  f.client.disconnect(false);
});

test("notes are acknowledged, rejected without a call, and flushed once idle", () => {
  const f = fixture("stage.js"), acks = [];
  f.app.peerLink.send = message => acks.push(message);
  f.client.activityStart();
  f.app.handlePeerData({ type: "note", text: "A" });
  assert.equal(acks.at(-1).status, "queued");
  f.client.activityEnd();
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(f.sent.at(-1).clientContent.turns[0].parts[0].text, "A");
  f.app.handlePeerData({ type: "note", text: "B" });
  assert.equal(acks.at(-1).status, "queued");
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(f.sent.at(-1).clientContent.turns[0].parts[0].text, "B");
  f.app.callActive = false;
  f.app.handlePeerData({ type: "note", text: "C" });
  assert.equal(acks.at(-1).status, "rejected");
});

test("remote restart only revives a call the stage has already started", () => {
  const f = fixture("stage.js"), messages = [];
  let starts = 0;
  f.app.startedOnce = true;
  f.app.peerLink.send = message => messages.push(message);
  f.app.startCall = () => starts++;
  f.app.handlePeerData({ type: "restart" });
  f.app.callActive = false;
  f.app.handlePeerData({ type: "restart" });
  assert.equal(starts, 1);
  f.app.audioPlayer.getContext = () => null;
  f.app.handlePeerData({ type: "restart" });
  assert.equal(starts, 1);
  assert.equal(messages.at(-1).type, "notice");
});

test("keepalive stays quiet while a reply is pending or something was sent recently", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const sent = [];
  const client = new shared.GeminiLiveClient({ on() {} });
  Object.assign(client, { ready: true, socket: { readyState: 1, send: raw => sent.push(raw) }, lastSentAt: Date.now() });
  client.startKeepalive();
  t.mock.timers.tick(50000);
  assert.equal(sent.length, 0);
  client.responsePending = true;
  t.mock.timers.tick(20000);
  assert.equal(sent.length, 0);
  client.responsePending = false;
  t.mock.timers.tick(10000);
  assert.equal(sent.length, 1);
  client.stopKeepalive();
});

test("a new segment session recalls earlier segments and notes without repeating the opening", () => {
  const f = fixture("stage.js");
  f.client.connect = () => {};
  f.client.config.sessionContext = "環境資訊";
  const open = () => {
    const before = f.sent.length;
    const next = { readyState: 1, send: raw => f.sent.push(JSON.parse(raw)), close() {} };
    f.client.socket = next;
    f.client.handleMessage(next, { setupComplete: {} });
    return f.sent.slice(before).map(x => x.clientContent.turns[0].parts[0].text);
  };
  f.client.switchSegment("[環節切換] 抽獎", "抽獎");
  assert.deepEqual(open(), ["環境資訊", "[環節切換] 抽獎"]);
  f.client.handleMessage(f.client.socket, { serverContent: { turnComplete: true } });
  f.client.sendNote("得獎者：小明");
  f.client.handleMessage(f.client.socket, { serverContent: { turnComplete: true } });
  f.app.handlePeerData({ type: "note", text: "快捷暖場", quick: true });
  f.client.switchSegment("[環節切換] 尾聲", "尾聲");
  const [context, opening] = open();
  assert.match(context, /進行過環節：抽獎\n- 現場備註：得獎者：小明/);
  assert.doesNotMatch(context, /尾聲|快捷暖場/);
  assert.equal(opening, "[環節切換] 尾聲");
  f.client.clearMemory();
  assert.equal(f.client.recap(), "");
  f.client.disconnect(false);
});

test("stop silences the rest of the reply and late tool calls, then the next note speaks", () => {
  const f = fixture("stage.js");
  f.client.sendText("環節提示");
  f.client.handleMessage(f.socket, { serverContent: audio });
  f.app.handlePeerData({ type: "stop" });
  assert.equal(f.stops(), 1);
  const played = f.played.length;
  f.client.handleMessage(f.socket, { serverContent: audio });
  f.client.handleMessage(f.socket, { toolCall });
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(f.played.length, played);
  assert.equal(f.sent.at(-1).toolResponse.functionResponses[0].scheduling, "SILENT");
  f.app.handlePeerData({ type: "note", text: "繼續" });
  f.client.handleMessage(f.socket, { serverContent: audio });
  assert.ok(f.played.length > played);
});

test("quick notes are validated and optional", () => {
  const segments = [{ id: "a", label: "A", context: "a" }];
  assert.deepEqual(shared.normalizeShowConfig({ schemaVersion: 1, segments }).quickNotes, []);
  assert.throws(() => shared.normalizeShowConfig({ schemaVersion: 1, segments, quickNotes: [{ label: "x" }] }), /快捷台詞/);
  const config = JSON.parse(readFileSync(new URL("config/show-config.json", root), "utf8"));
  assert.equal(shared.normalizeShowConfig(config).quickNotes.length, 3);
});

test("only an open channel with the owner's token can replace the remote", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { PeerLink, EventBus } = loadPage("stage.js", { setTimeout, clearTimeout });
  const link = new PeerLink(new EventBus());
  function channel(token) {
    const handlers = {};
    const conn = { metadata: { token }, on: (name, cb) => handlers[name] = cb,
      send(data) { this.last = data; }, close() { this.closed = true; handlers.close(); },
      openNow() { this.open = true; handlers.open(); } };
    link.attachDataConnection(conn);
    return conn;
  }
  const owner = crypto.randomUUID();
  const first = channel(owner);
  first.openNow();
  const other = channel(crypto.randomUUID());
  assert.equal(link.dataConn, first);
  other.openNow();
  assert.equal(other.last.type, "pair-rejected");
  assert.equal(link.dataConn, first);
  const again = channel(owner);
  assert.equal(first.closed, undefined);
  again.openNow();
  assert.ok(first.closed);
  assert.equal(link.dataConn, again);
  link.unpair();
  assert.equal(link.dataConn, null);
  const replacement = channel(crypto.randomUUID());
  replacement.openNow();
  assert.equal(replacement.last.type, "pair-ok");
});

test("five taps produce one segment only after successful setup and end resets it", async () => {
  const f = fixture("stage.js");
  let connections = 0;
  f.client.connect = () => connections++;
  for (let i = 0; i < 5; i++) f.app.activateSegment({ id: "id" + i, context: "opening", label: "first" });
  assert.equal(connections, 1);
  assert.equal(f.client.recap(), "");
  f.client.socket = f.socket;
  f.client.handleMessage(f.socket, { setupComplete: {} });
  assert.equal(f.app.currentSegmentId, "id0");
  assert.match(f.client.recap(), /first/);
  await f.app.endCall();
  assert.equal(f.app.currentSegmentId, "");
  assert.equal(f.client.recap(), "");
});

test("note receipts survive queries, duplicates and actual audio drain", () => {
  const f = fixture("stage.js"), messages = [];
  f.app.peerLink.send = m => messages.push(m);
  for (const id of ["a", "b", "b", "c"]) f.app.handlePeerData({ type: "note", id, text: id });
  assert.equal(f.sent.length, 1);
  f.client.handleMessage(f.socket, { serverContent: audio });
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.equal(f.sent.length, 1);
  f.app.handlePeerData({ type: "note-query", id: "a" });
  assert.equal(messages.at(-1).status, "playing");
  f.app.bus.emit("audio.drained", {});
  assert.equal(f.app.receipts.get("a"), "finished");
  assert.equal(f.app.receipts.get("b"), "sent");
  f.client.handleMessage(f.socket, { serverContent: { turnComplete: true } });
  assert.deepEqual(f.sent.map(m => m.clientContent.turns[0].parts[0].text), ["a", "b", "c"]);
  f.app.handlePeerData({ type: "note", id: "d", text: "stop" });
  f.app.stopSpeaking();
  assert.equal(f.app.receipts.get("c"), "interrupted");
  assert.equal(f.app.receipts.get("d"), "cancelled");
  assert.equal(f.client.pendingNotes.length, 0);
});

test("unresponsive setup closes only the pending socket and retries", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class Socket { close() { this.closed = true; } }
  t.mock.property(globalThis, "WebSocket", Socket);
  const f = fixture("stage.js");
  f.client.ready = false;
  f.client.connect(false);
  const socket = f.client.socket;
  t.mock.timers.tick(15000);
  assert.equal(socket.closed, true);
  assert.equal(f.client.failures, 1);
  t.mock.timers.tick(1000);
  assert.ok(f.client.socket && f.client.socket !== socket);
  f.client.disconnect(false);
});

test("segment timing and instructions are optional and validated", () => {
  const config = { schemaVersion: 1, segments: [{ id: "a", label: "A", context: "go", durationMinutes: 2, operatorHint: "cue" }] };
  assert.deepEqual(shared.normalizeShowConfig(config).segments, config.segments);
  config.segments[0].durationMinutes = -1;
  assert.throws(() => shared.normalizeShowConfig(config));
});

test("Gemini TTS requests the Live voice and individual styled lines without storing interactions", async t => {
  const { synthesize, LINES } = await import("../backup-tts.js");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /v1beta\/interactions$/);
    const body = JSON.parse(options.body);
    assert.equal(body.model, "gemini-3.8-flash-tts");
    assert.equal(body.store, false);
    assert.equal(body.generation_config.speech_config[0].voice, "Aoede");
    const part = body.input[0].content[0];
    assert.match(part.annotations[0].style, /台灣華語/);
    calls.push(part.text);
    return Response.json({ steps: [{ type: "model_output", content: [{ type: "audio", data: "AQI=" }] }] });
  });
  for (const text of Object.values(LINES)) assert.deepEqual([...new Uint8Array(await synthesize("mock", "aoede", text))], [1, 2]);
  assert.deepEqual(calls, Object.values(LINES));
});

test("emergency stop clears a pending segment before setup completes", () => {
  const f = fixture("stage.js");
  f.client.connect = () => {};
  f.app.activateSegment({ id: "next", label: "Next", context: "never say this" });
  f.app.stopSpeaking();
  f.client.socket = f.socket;
  f.client.handleMessage(f.socket, { setupComplete: {} });
  assert.equal(f.client.recap(), "");
  assert.ok(!f.sent.some(message => JSON.stringify(message).includes("never say this")));
  f.client.disconnect(false);
});

test("a reconnect sends the current Gemini status with remaining retry delay", () => {
  const f = fixture("stage.js"), messages = [];
  f.app.peerLink.send = m => messages.push(m);
  f.app.setPeerStatus = f.app.setPairPanelVisible = () => {};
  f.app.connectionStatus = "reconnecting";
  f.app.retryAt = Date.now() + 2500;
  f.app.bus.emit("peerlink.connected", {});
  assert.equal(messages[0].status, "reconnecting");
  assert.ok(messages[0].retryIn > 0 && messages[0].retryIn <= 2500);
});

test("a TTS failure never silently falls back to another voice or local synthesis", async t => {
  const { synthesize } = await import("../backup-tts.js");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(null, { status: 429 });
  });
  await assert.rejects(synthesize("", "aoede", "test"), /金鑰/);
  await assert.rejects(synthesize("key", "aoede", "test"), /429/);
  assert.equal(calls, 1);
});

function makeAvatar(bus) {
  const canvas = { getContext() {}, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({}) };
  globalThis.OffscreenCanvas = class { getContext() {} };
  try { return new LunaAvatarController(canvas, bus); }
  finally { delete globalThis.OffscreenCanvas; }
}

test("Luna has all 33 images for the 11 supported emotions", () => {
  assert.equal(emotions.AVATAR_EMOTIONS.length, 11);
  assert.equal(new Set(LUNA_SPRITE_KEYS).size, 33);
  for (const key of LUNA_SPRITE_KEYS) {
    assert.equal(readFileSync(new URL("avatars/luna/" + key + ".webp", root)).toString("ascii", 8, 12), "WEBP");
  }
});

test("stage listening follows remote PCM only during PTT and leaves samples intact", () => {
  const { app } = fixture("stage.js");
  const avatar = makeAvatar(app.bus);
  const forwarded = [];
  app.gemini.sendAudio = bytes => forwarded.push(bytes);
  app.bus.emit("avatar.state", { state: "listening" });
  const message = { type: "audio", bytes: Uint8Array.of(0, 64) };
  app.handlePeerData(message);
  avatar.update(.05);
  assert.equal(avatar.layers.cur, "neutral");
  app.pttActive = true;
  app.handlePeerData(message);
  avatar.update(.05);
  assert.equal(avatar.layers.cur, "curious");
  assert.deepEqual(forwarded, [Uint8Array.of(0, 64)]);
  for (let i = 0; i < 15; i++) avatar.update(.1);
  assert.equal(avatar.layers.cur, "neutral");
  avatar.dispose();
});

test("failed sprite decoding reports a load error without a ready event", async t => {
  const { app } = fixture("app.js");
  const avatar = makeAvatar(app.bus);
  const events = [];
  app.bus.on("avatar.ready", () => events.push("ready"));
  app.bus.on("avatar.error", error => events.push(error.message));
  t.after(() => { delete globalThis.Image; });
  globalThis.Image = class { async decode() { throw new Error("Invalid WebP"); } };
  assert.equal(await avatar.load(), false);
  assert.deepEqual(events, ["Invalid WebP"]);
  avatar.dispose();
});
