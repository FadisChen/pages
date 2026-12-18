import { mkdir, writeFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { LINES, synthesize } from "./backup-tts.js";
import { DEFAULT_VOICE } from "./voice-list.js";

const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
if (!key) {
  console.error("缺少 GEMINI_API_KEY 或 GOOGLE_API_KEY，未呼叫 Gemini。");
  process.exit(1);
}
const voice = process.argv[2] || DEFAULT_VOICE;
if (!/^[a-z0-9_-]+$/i.test(voice)) throw new Error("請提供有效的聲線 ID。");
const folder = new URL("./nami-tts-v1/" + voice + "/", import.meta.url);
await mkdir(folder, { recursive: true });
for (const [id, text] of Object.entries(LINES)) {
  const file = new URL(id + ".wav", folder);
  try {
    await access(file);
    console.log("保留既有音檔", fileURLToPath(file));
    continue;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const bytes = Buffer.from(await synthesize(key.trim(), voice, text));
  if (bytes.length <= 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Gemini 未回傳有效 WAV，未寫入 " + id);
  }
  await writeFile(file, bytes, { flag: "wx" });
  console.log("已產生", fileURLToPath(file));
}
