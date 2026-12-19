// 救場語音：由 generate-backups.mjs 用 Live 的同一個聲音預錄成靜態 WAV，這裡只負責載入。
export const LINES = {
  applause: "讓我們再次給予熱烈的掌聲！",
  wait: "請大家稍候一下，精彩的活動馬上繼續！",
  meal: "大家先享用美食，稍後還有精彩的活動喔！",
  draw: "請大家準備好手中的抽獎券！",
  handover: "接下來，讓我們把時間交給現場主持人。",
};

export async function loadClip(context, id) {
  const file = await fetch("./backup-clips/" + id + ".wav").catch(() => null);
  if (!file?.ok || file.headers.get("content-type")?.includes("text/html")) return null;
  const decoded = await context.decodeAudioData(await file.arrayBuffer());
  const samples = Int16Array.from(decoded.getChannelData(0), value => Math.round(Math.min(1, Math.max(-1, value)) * 32767));
  return { bytes: new Uint8Array(samples.buffer), rate: decoded.sampleRate };
}
