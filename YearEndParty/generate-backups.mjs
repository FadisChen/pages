// 用現場同一個 Live 模型、聲音與主持人設定預錄救場語音。
// 執行：GEMINI_API_KEY=... node generate-backups.mjs [--overwrite] [--force]
//   --overwrite 重錄已存在的音檔；--force 即使逐字稿和台詞不一致也寫檔。
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import { GeminiLiveClient } from "./live-session.js";
import { LINES } from "./backup-clips.js";
import { normalizeShowConfig } from "./show-config.js";

const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
if (!key) {
  console.error("缺少 GEMINI_API_KEY 或 GOOGLE_API_KEY，未呼叫 Gemini。");
  process.exit(1);
}
const overwrite = process.argv.includes("--overwrite");
const force = process.argv.includes("--force");

function record(text, userSystemPrompt) {
  return new Promise((resolve, reject) => {
    const listeners = new Map();
    const bus = {
      on: (type, handler) => listeners.set(type, [...(listeners.get(type) || []), handler]),
      emit: (type, data) => (listeners.get(type) || []).forEach((handler) => handler(data)),
    };
    const client = new GeminiLiveClient(bus);
    const chunks = [];
    let transcript = "", rate = 24000, settle;
    const finish = (error) => {
      clearTimeout(timer);
      clearTimeout(settle);
      client.disconnect(false);
      error ? reject(error) : resolve({ pcm: Buffer.concat(chunks), rate, transcript });
    };
    const timer = setTimeout(() => finish(new Error("錄音逾時")), 60000);
    bus.on("gemini.connected", () => client.sendText("請直接對現場來賓說出下面這句話，一字不改、不加任何字，也不要呼叫任何工具：" + text));
    bus.on("gemini.audio", ({ bytes, sampleRate }) => { chunks.push(bytes); rate = sampleRate; });
    bus.on("gemini.model-transcript", (part) => { transcript += part; });
    // 逐字稿可能比 turnComplete 晚到一點。
    bus.on("gemini.turn-complete", () => { if (chunks.length) settle = setTimeout(finish, 1000); });
    bus.on("gemini.error", finish);
    bus.on("gemini.connection-lost", () => setTimeout(() => finish(new Error("Live 連線中斷")), 0));
    // sessionContext 不可為空：第一則 clientContent 會被當成歷史，不會觸發回覆。
    client.start({ apiKey: key, userSystemPrompt, sessionContext: "【錄製救場語音】接下來請照指令說話。" });
  });
}

function toWav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const bare = (value) => value.replace(/[\p{P}\p{S}\s]/gu, "");
const config = normalizeShowConfig(JSON.parse(await readFile(new URL("./config/show-config.json", import.meta.url), "utf8")));
const folder = new URL("./backup-clips/", import.meta.url);
await mkdir(folder, { recursive: true });
for (const [id, text] of Object.entries(LINES)) {
  const file = new URL(id + ".wav", folder);
  if (!overwrite && await access(file).then(() => true, () => false)) {
    console.log("保留既有音檔", id);
    continue;
  }
  try {
    const { pcm, rate, transcript } = await record(text, config.host.userSystemPrompt);
    if (bare(transcript) !== bare(text)) {
      console.warn(`${id} 逐字稿不一致：「${transcript}」`);
      if (!force) { console.warn("未寫檔；請重跑，或聽過確認後用 --force。"); process.exitCode = 1; continue; }
    }
    await writeFile(file, toWav(pcm, rate));
    console.log("已產生", id);
  } catch (error) {
    console.error(id, "失敗：", error.message);
    process.exitCode = 1;
  }
}
