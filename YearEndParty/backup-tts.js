import { BUILTIN_FEMALE_VOICES } from "./voice-list.js";

export const LINES = {
  applause: "讓我們再次給予熱烈的掌聲！",
  wait: "請大家稍候一下，精彩的活動馬上繼續！",
  meal: "大家先享用美食，稍後還有精彩的活動喔！",
  draw: "請大家準備好手中的抽獎券！",
  handover: "接下來，讓我們把時間交給現場主持人。",
};
const model = "gemini-3.8-flash-tts";
const style = "台灣華語，台灣公司尾牙主持人 Nami，溫暖自然、親切有活力，像面對現場來賓說話。語速適中，重點稍作停頓，收尾俐落，不要廣告腔。";

export async function synthesize(key, voice, text) {
  if (!key || !voice || !text) throw new Error("請先設定金鑰與聲線。");
  const name = BUILTIN_FEMALE_VOICES.includes(voice) ? voice[0].toUpperCase() + voice.slice(1) : voice;
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      model, store: false,
      input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style }] }] }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: name }] },
    }),
  });
  if (!response.ok) throw new Error("Gemini TTS HTTP " + response.status + "，請確認金鑰、額度與聲線支援。");
  const result = await response.json();
  const audio = result.output_audio || result.steps?.filter(step => step.type === "model_output")
    .flatMap(step => step.content || []).findLast(part => part.type === "audio");
  if (!audio?.data) throw new Error("Gemini TTS 未傳回音訊。");
  return Uint8Array.from(atob(audio.data), char => char.charCodeAt(0)).buffer;
}

export async function loadClip(context, voice, id, key) {
  const path = "./nami-tts-v1/" + encodeURIComponent(voice) + "/" + id + ".wav";
  const cache = await caches.open("year-end-party-" + model);
  let wav = key ? await synthesize(key, voice, LINES[id]) : await (await cache.match(path))?.arrayBuffer();
  if (!wav && !key) {
    const file = await fetch(path).catch(() => null);
    if (file?.ok && !file.headers.get("content-type")?.includes("text/html")) wav = await file.arrayBuffer();
  }
  if (!wav) return null;
  const decoded = await context.decodeAudioData(wav.slice(0));
  const channel = decoded.getChannelData(0);
  const samples = Int16Array.from(channel, value => Math.round(Math.min(1, Math.max(-1, value)) * 32767));
  if (key) await cache.put(path, new Response(wav, { headers: { "Content-Type": "audio/wav" } }));
  return { bytes: new Uint8Array(samples.buffer), rate: decoded.sampleRate, wav };
}
