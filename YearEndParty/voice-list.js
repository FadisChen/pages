// gemini-4-live 的預設聲音超過 2000 種（依語言分組），改由 Voices API 載入，讓設定頁可以挑選。
const VOICES_URL = "https://generativelanguage.googleapis.com/v1beta/voices";
const MAX_PAGES = 10;
const DEFAULT_VOICE = "aoede";
// 舊版 30 種聲音中，Voices API 標示為 female 的 13 種；需與 stage.html／index.html 的預設選項一致。
const BUILTIN_FEMALE_VOICES = Object.freeze(["zephyr", "kore", "leda", "aoede", "callirrhoe", "autonoe", "despina", "erinome", "laomedeia", "achernar", "gacrux", "vindemiatrix", "sulafat"]);

// femaleVoiceOnly 表示這筆設定是在只列女聲之後存的；更早的設定可能是男聲，只認得內建女聲。
function toFemaleVoice({ voice, femaleVoiceOnly } = {}) {
  if (femaleVoiceOnly && voice) return voice;
  const id = String(voice || "").toLowerCase();
  return BUILTIN_FEMALE_VOICES.includes(id) ? id : DEFAULT_VOICE;
}

async function fetchVoiceCatalog(apiKey, { fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) throw new Error("請先填入 Gemini API key，再載入聲音清單。");
  const voices = [];
  let token = "";
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = `${VOICES_URL}?type=prebuilt&pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
    const response = await fetchImpl(url, { headers: { "x-goog-api-key": apiKey } });
    if (!response?.ok) throw new Error(`聲音清單載入失敗（HTTP ${response?.status || "unknown"}）。`);
    const body = await response.json();
    for (const item of body.voices || []) {
      if (!item?.id || item.gender !== "female") continue;
      const details = item.persona || "";
      voices.push({ id: String(item.id), label: `${item.display_name || item.id}${details ? ` · ${details}` : ""}`, language: item.language_code || "other" });
    }
    token = body.next_page_token || "";
    if (!token) break;
  }
  return voices;
}

function listVoiceLanguages(voices) {
  const counts = new Map();
  for (const voice of voices) counts.set(voice.language, (counts.get(voice.language) || 0) + 1);
  return [...counts].map(([code, count]) => ({ code, count })).sort((a, b) => a.code.localeCompare(b.code));
}

function setOptions(select, options) {
  select.replaceChildren(...options.map(({ value, label }) => {
    const option = select.ownerDocument.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  }));
}

// 目前選定的聲音一定要留在選單內，否則 select.value 會被瀏覽器清成空字串而悄悄退回預設聲音。
function ensureVoiceOption(select, value) {
  if (!value || [...select.options].some((option) => option.value === value)) return;
  const option = select.ownerDocument.createElement("option");
  option.value = value;
  option.textContent = value;
  select.prepend(option);
}

function fillVoiceSelect(select, voices, language, current) {
  const matches = voices.filter((voice) => voice.language === language);
  setOptions(select, matches.map((voice) => ({ value: voice.id, label: voice.label })));
  ensureVoiceOption(select, current);
  select.value = current || matches[0]?.id || "";
}

// 載入清單並填入語言與聲音兩個選單；預設顯示目前聲音所在語言，找不到則用 zh-CN、en-US 或第一個語言。
async function populateVoiceControls({ apiKey, voiceSelect, languageSelect, fetchImpl }) {
  const voices = await fetchVoiceCatalog(apiKey, { fetchImpl });
  const languages = listVoiceLanguages(voices);
  if (!languages.length) throw new Error("聲音清單是空的。");
  setOptions(languageSelect, languages.map(({ code, count }) => ({ value: code, label: `${code}（${count}）` })));
  // 舊選單的名稱是 Aoede 這種大寫開頭，Voices API 的 id 是小寫；對得上就沿用 API 的 id。
  const matched = voices.find((voice) => voice.id === voiceSelect.value.toLowerCase());
  const current = matched?.id || voiceSelect.value;
  const currentLanguage = matched?.language;
  const initial = [currentLanguage, "zh-CN", "en-US"].find((code) => languages.some((entry) => entry.code === code)) || languages[0].code;
  languageSelect.value = initial;
  fillVoiceSelect(voiceSelect, voices, initial, current);
  languageSelect.onchange = () => { fillVoiceSelect(voiceSelect, voices, languageSelect.value, ""); voiceSelect.dispatchEvent(new Event("input", { bubbles: true })); };
  return { count: voices.length, languages: languages.length };
}

export { BUILTIN_FEMALE_VOICES, DEFAULT_VOICE, toFemaleVoice, ensureVoiceOption, fetchVoiceCatalog, fillVoiceSelect, listVoiceLanguages, populateVoiceControls };
