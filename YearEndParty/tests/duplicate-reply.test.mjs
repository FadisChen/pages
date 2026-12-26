import test from "node:test";
import assert from "node:assert/strict";
import { DuplicateReplyGuard, repeatsFromStart } from "../duplicate-reply.js";
import { GeminiLiveClient } from "../live-session.js";

const REPLY = "各位貴賓晚安，歡迎來到今天的尾牙晚會，祝大家吃得開心玩得盡興。";
const OTHER = "接下來是最期待的抽獎時間，請大家把手上的摸彩券準備好。";
const audio = (id) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: id } }] } } });
const text = (value) => ({ serverContent: { outputTranscription: { text: value } } });
const user = (value) => ({ serverContent: { inputTranscription: { text: value } } });
const done = { serverContent: { turnComplete: true } };
const generated = { serverContent: { generationComplete: true } };
const say = (value, size = 4, id = "AAAA") => {
  const messages = [];
  for (let index = 0; index < value.length; index += size) messages.push(audio(id), text(value.slice(index, index + size)));
  return messages;
};

function run(messages, options = {}) {
  const reports = [];
  const guard = new DuplicateReplyGuard({ onReport: (report) => reports.push(report), ...options });
  const steps = messages.map((message) => (typeof message === "function" ? (message(guard), []) : guard.process(message)));
  const output = steps.flat();
  return {
    reports, steps, output,
    text: output.map((item) => item.serverContent?.outputTranscription?.text || "").join(""),
    audio: output.filter((item) => item.serverContent?.modelTurn).map((item) => item.serverContent.modelTurn.parts[0].inlineData.data),
    turns: output.filter((item) => item.serverContent?.turnComplete).length,
  };
}

test("a second identical turn without user input is removed, audio included", () => {
  const result = run([...say(REPLY), done, ...say(REPLY, 5, "BBBB"), done]);
  assert.equal(result.text, REPLY);
  assert.ok(!result.audio.includes("BBBB"));
  assert.equal(result.turns, 2);
  assert.deepEqual(result.reports.map(({ kind, removed }) => ({ kind, removed })), [{ kind: "turn", removed: true }]);
});

test("normal replies pass every message through unchanged and unheld", () => {
  const messages = [...say(REPLY), generated, done, user("抽獎"), ...say(OTHER), generated, done];
  const result = run(messages);
  assert.deepEqual(result.steps, messages.map((message) => [message]));
  assert.deepEqual(result.reports, []);
});

test("a reply that starts well after playback ended is never held", () => {
  let time = 0;
  const second = [...say(REPLY), done];
  const result = run([...say(REPLY), done, () => { time += 2000; }, ...second], { now: () => time });
  assert.deepEqual(result.steps.slice(-second.length), second.map((message) => [message]));
});

test("the window counts from the end of playback, not from when the audio arrived", () => {
  let time = 0;
  const fourSeconds = "A".repeat(256000);
  const result = run([audio(fourSeconds), text(REPLY), done, () => { time += 5000; }, ...say(REPLY), done], { now: () => time });
  assert.equal(result.text, REPLY);
});

test("a third copy is removed as well", () => {
  const result = run([...say(REPLY), done, ...say(REPLY), done, ...say(REPLY), done]);
  assert.equal(result.text, REPLY);
  assert.equal(result.reports.length, 2);
});

test("punctuation differences between turns still count as duplicates", () => {
  assert.equal(run([...say(REPLY), done, ...say("各位貴賓晚安 歡迎來到今天的尾牙晚會！祝大家吃得開心，玩得盡興"), done]).text, REPLY);
});

test("a single different character keeps the reply", () => {
  const changed = REPLY.replace("玩得盡興", "玩得高興");
  assert.notEqual(changed, REPLY);
  assert.equal(run([...say(REPLY), done, ...say(changed), done]).text, REPLY + changed);
});

test("text the client sent protects the repeated reply, also when it was sent mid-reply", () => {
  const input = (guard) => guard.noteUserInput();
  assert.equal(run([...say(REPLY), done, input, ...say(REPLY), done]).text, REPLY + REPLY);
  const first = say(REPLY);
  assert.equal(run([...first.slice(0, 6), input, ...first.slice(6), done, ...say(REPLY), done]).text, REPLY + REPLY);
});

test("user transcription protects a repeat, and releases one that is already held", () => {
  assert.equal(run([...say(REPLY), done, user("再說一次"), ...say(REPLY), done]).text, REPLY + REPLY);
  const second = say(REPLY);
  assert.equal(run([...say(REPLY), done, ...second.slice(0, 6), user("再說一次"), ...second.slice(6), done]).text, REPLY + REPLY);
});

test("late user transcription during the first reply does not protect the duplicate", () => {
  const first = say(REPLY);
  const result = run([...first.slice(0, 4), user("開場"), ...first.slice(4), done, ...say(REPLY), done]);
  assert.equal(result.text, REPLY);
});

test("a different follow-up is released in order as soon as it diverges", () => {
  const followUp = "各位貴賓請看大螢幕，我們準備了一段精彩影片。";
  const second = say(followUp, 4, "BBBB");
  const result = run([...say(REPLY), done, ...second, done]);
  assert.equal(result.text, REPLY + followUp);
  assert.equal(result.audio.filter((id) => id === "BBBB").length, second.length / 2);
  const start = say(REPLY).length + 1;
  assert.deepEqual(result.steps[start + 3], second.slice(0, 4)); // 第二塊逐字稿一出現分歧就放行
});

test("a repeat that continues with new content is kept whole", () => {
  const longer = `${REPLY}接著請總經理上台為我們說幾句話，掌聲歡迎。`;
  assert.equal(run([...say(REPLY), done, ...say(longer), done]).text, REPLY + longer);
});

test("the same reply twice within one turn keeps only the first copy", () => {
  for (const size of [3, 4, 7, 11]) {
    const result = run([...say(REPLY + REPLY, size), generated, done]);
    // 切塊落在開頭三字中間時，最多漏出兩個字。
    assert.ok(result.text.startsWith(REPLY) && result.text.length <= REPLY.length + 2, `${size}: ${result.text}`);
    assert.deepEqual(result.reports.map(({ kind, removed }) => ({ kind, removed })), [{ kind: "within-turn", removed: true }]);
  }
});

test("award lines that differ by a single character are never removed", () => {
  const winners = "恭喜工程部的王小明獲得現金紅包五千元！恭喜工程部的王小華獲得現金紅包五千元！";
  for (const size of [2, 4, 9, 20, 40]) {
    const result = run([...say(winners, size), done]);
    assert.equal(result.text, winners);
    assert.equal(result.audio.length, Math.ceil(winners.length / size));
  }
});

test("a script that returns to its opening line is not removed", () => {
  const script = `${REPLY}${OTHER}各位貴賓晚安，歡迎來到今天的尾牙晚會。`;
  const result = run([...say(script), done]);
  assert.equal(result.text, script);
  assert.deepEqual(result.reports, []);
});

test("a tail that only resembles the opening is released at generationComplete, before turnComplete", () => {
  const tail = say("各位貴賓晚安", 6, "BBBB");
  const result = run([...say(REPLY + OTHER), ...tail, generated, done]);
  assert.deepEqual(result.steps.at(-2), [...tail.slice(1), generated]);
  assert.deepEqual(result.steps.at(-1), [done]);
});

test("a short reply repeated as a turn of its own is removed", () => {
  assert.equal(run([...say("好的，沒問題。"), done, ...say("好的，沒問題。"), done]).text, "好的，沒問題。");
});

test("very short replies and short phrases repeated within a turn are kept", () => {
  assert.equal(run([...say("好的。"), done, ...say("好的。"), done]).text, "好的。好的。");
  assert.equal(run([...say("好的，沒問題。好的，沒問題。"), done]).text, "好的，沒問題。好的，沒問題。");
});

test("a tool-only turn in between does not hide the duplicate", () => {
  assert.equal(run([...say(REPLY), done, done, ...say(REPLY), done]).text, REPLY);
});

test("audio without transcription is held only briefly", () => {
  let time = 0;
  const result = run([...say(REPLY), done, audio("BBBB"), () => { time += 1600; }, audio("CCCC"), audio("DDDD"), done], { now: () => time });
  assert.deepEqual(result.audio.slice(-3), ["BBBB", "CCCC", "DDDD"]);
});

test("interruption and reconnection clear the comparison state and any held audio", () => {
  for (const boundary of [{ serverContent: { interrupted: true } }, { setupComplete: {} }]) {
    assert.equal(run([...say(REPLY), done, boundary, ...say(REPLY), done]).text, REPLY + REPLY);
    assert.deepEqual(run([...say(REPLY), done, audio("BBBB"), boundary]).steps.at(-1), [boundary]);
  }
});

test("tool calls pass through while a reply is held", () => {
  const call = { toolCall: { functionCalls: [{ id: "1", name: "set_avatar_emotion" }] } };
  assert.ok(run([...say(REPLY), done, ...say(REPLY).slice(0, 4), call]).output.includes(call));
});

test("an IDLE status ends the turn like turnComplete", () => {
  const idle = { interactionStatus: "IDLE" };
  const result = run([...say(REPLY), idle, ...say(REPLY), idle, done]);
  assert.equal(result.text, REPLY);
  assert.equal(result.output.filter((message) => message === idle || message.interactionStatus).length, 2);
});

test("repeatsFromStart accepts only an exact repeat", () => {
  assert.equal(repeatsFromStart(OTHER, REPLY), false);
  assert.equal(repeatsFromStart(REPLY, REPLY), true);
  assert.equal(repeatsFromStart(REPLY.replace("尾牙", "尾芽"), REPLY), false);
});

// ---- GeminiLiveClient ----

const CHUNKS = say(REPLY).length / 2;
function clientFixture() {
  const events = [], sent = [], handlers = new Map();
  const bus = {
    on: (type, handler) => handlers.set(type, [...(handlers.get(type) || []), handler]),
    emit: (type, data) => { events.push([type, data]); for (const handler of handlers.get(type) || []) handler(data); },
  };
  bus.on("avatar.gesture", (request) => { request.accepted = true; });
  const client = new GeminiLiveClient(bus);
  const socket = { readyState: 1, closes: 0, send: (raw) => sent.push(JSON.parse(raw)), close() { this.closes += 1; } };
  Object.assign(client, { socket, ready: true, stopped: false, config: {} });
  const logs = [];
  client.log = (line) => logs.push(line);
  return {
    client, socket, sent, logs, events, bus,
    feed: (...messages) => { for (const message of messages) client.handleMessage(socket, message); },
    count: (type) => events.filter(([name]) => name === type).length,
    texts: () => events.filter(([name]) => name === "gemini.model-transcript").map(([, value]) => value).join(""),
    notes: () => events.filter(([name]) => name === "gemini.note").map(([, value]) => `${value.id}:${value.status}`),
    drain: () => bus.emit("audio.drained", {}),
  };
}
const toolCall = (name, args, id = "t1") => ({ toolCall: { functionCalls: [{ id, name, args }] } });

test("client: a duplicated turn is not played or captioned, and leaves the client idle", () => {
  const f = clientFixture();
  f.client.sendText("開場");
  f.feed(...say(REPLY), done, ...say(REPLY), done);
  assert.equal(f.count("gemini.audio"), CHUNKS);
  assert.equal(f.texts(), REPLY);
  assert.equal(f.count("gemini.turn-complete"), 2);
  f.drain();
  const { responsePending, playbackPending, turnHadAudio, turnHadTool } = f.client;
  assert.deepEqual({ responsePending, playbackPending, turnHadAudio, turnHadTool },
    { responsePending: false, playbackPending: false, turnHadAudio: false, turnHadTool: false });
  assert.equal(f.logs.filter((line) => line.includes("audio start")).length, 2); // log 保留伺服器實際送出的內容
  assert.equal(f.logs.filter((line) => line.startsWith("重複回覆已移除 kind=turn")).length, 1);
  assert.ok(!f.logs.join().includes("貴賓"));
});

test("client: notes, GoAway and keepalive wait for a held reply; the active note then finishes", () => {
  const f = clientFixture();
  f.client.sendNote("第一則", { id: "a" });
  f.feed(...say(REPLY), done);
  f.client.sendNote("第二則", { id: "b" });
  f.feed(...say(REPLY).slice(0, 6), { goAway: { timeLeft: "30s" } });
  f.drain(); // 第一次已播完，第二次仍暫扣
  assert.equal(f.sent.length, 1);
  assert.equal(f.socket.closes, 0);
  assert.deepEqual(f.notes(), ["a:sent", "a:playing"]);
  f.feed(...say(REPLY).slice(6), done);
  assert.deepEqual(f.notes(), ["a:sent", "a:playing", "a:finished", "b:sent"]);
  assert.equal(f.count("gemini.audio"), CHUNKS);
  f.feed(...say(REPLY), done); // 第二則要求唸同一段，照常播出
  assert.equal(f.count("gemini.audio"), CHUNKS * 2);
  f.drain();
  assert.equal(f.socket.closes, 1);
});

test("client: a held reply that turns out different is played whole and in order", () => {
  const f = clientFixture();
  const second = "各位貴賓請看大螢幕，我們準備了一段精彩影片。";
  f.client.sendText("開場");
  f.feed(...say(REPLY), done, ...say(second), done);
  assert.equal(f.texts(), REPLY + second);
  assert.equal(f.count("gemini.audio"), CHUNKS + say(second).length / 2);
  assert.equal(f.client.playbackPending, true);
});

test("client: push-to-talk protects the repeat at once and discards what was held", () => {
  const f = clientFixture();
  f.client.sendText("開場");
  f.feed(...say(REPLY), done);
  f.client.activityStart();
  f.client.activityEnd();
  f.feed(...say(REPLY), done); // 收音的逐字稿還沒到
  assert.equal(f.count("gemini.audio"), CHUNKS * 2);
  f.drain();

  f.feed(...say(REPLY).slice(0, 6));
  assert.equal(f.count("gemini.audio"), CHUNKS * 2);
  f.client.activityStart();
  f.feed(...say(REPLY).slice(6), done);
  assert.equal(f.count("gemini.audio"), CHUNKS * 2); // 被按下收音打斷，不補播
  f.client.activityEnd();
  f.feed(...say(REPLY), done);
  assert.equal(f.count("gemini.audio"), CHUNKS * 3);
});

test("client: a reply the audience did not hear is not used to remove the next one", () => {
  for (const mute of [
    (f) => { f.client.backupActive = true; },
    (f) => { f.client.suppressAudio = true; },
    (f) => f.client.stopSpeaking(),
  ]) {
    const f = clientFixture();
    f.client.sendText("開場");
    f.feed(...say(REPLY).slice(0, 4));
    mute(f);
    f.feed(...say(REPLY).slice(4), done);
    f.client.backupActive = false;
    const before = f.count("gemini.audio");
    f.feed(...say(REPLY), done);
    assert.equal(f.count("gemini.audio") - before, CHUNKS);
  }
  // 救場語音在回合中途播完：同一回合內先前沒播出的部分也不算講過。
  const f = clientFixture();
  f.client.backupActive = true;
  f.feed(...say(REPLY));
  f.client.backupActive = false;
  f.feed(...say(REPLY), done);
  assert.equal(f.count("gemini.audio"), CHUNKS);
});

test("client: stopping while a repeat is held drops it for good", () => {
  const f = clientFixture();
  f.client.sendText("開場");
  f.feed(...say(REPLY), done, ...say(REPLY).slice(0, 6));
  f.client.stopSpeaking();
  f.feed(...say(REPLY).slice(6), done);
  assert.equal(f.count("gemini.audio"), CHUNKS);
  assert.equal(f.client.responsePending, false);
});

test("client: a removed repeat still counts as spoken for tool replies and gestures", () => {
  for (const early of [false, true]) {
    const f = clientFixture();
    f.client.sendText("開場");
    f.feed(...say(REPLY), done);
    f.client.replied = false;
    f.feed(...say(REPLY).slice(0, 6), toolCall("play_avatar_gesture", { gesture: "bow" }));
    if (early) f.client.sendToolResponses(f.socket); // 2 秒保底先送出
    f.feed(...say(REPLY).slice(6), done);
    const replies = f.sent.filter((message) => message.toolResponse);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].toolResponse.functionResponses[0].scheduling, "SILENT");
    assert.equal(f.client.responsePending, false);
    assert.equal(f.client.gestureUsed, false);
    assert.equal(f.count("avatar.gesture-turn-complete"), 2); // 待播動作不會留到下一段
  }
});

test("client: a repeat after reconnecting is played", () => {
  const f = clientFixture();
  f.client.connect = () => {};
  f.client.sendText("開場");
  f.feed(...say(REPLY), done, ...say(REPLY).slice(0, 4));
  f.client.handleClose(f.socket, { code: 1006 });
  const next = { readyState: 1, send() {}, close() {} };
  f.client.socket = next;
  for (const message of [{ setupComplete: {} }, ...say(REPLY), done]) f.client.handleMessage(next, message);
  assert.equal(f.count("gemini.audio"), CHUNKS * 2);
  f.client.disconnect(false);
});

test("a line said three times or more in one turn is kept whole", () => {
  for (const times of [3, 4, 5]) {
    const chant = "恭喜發財，萬事如意，身體健康！".repeat(times);
    assert.equal(run([...say(chant), generated, done]).text, chant);
  }
});
