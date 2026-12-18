import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_FEMALE_VOICES, toFemaleVoice, ensureVoiceOption, fetchVoiceCatalog, fillVoiceSelect, listVoiceLanguages, populateVoiceControls } from "../voice-list.js";

function fakeSelect(initial = "") {
  const doc = { createElement: () => ({ value: "", textContent: "" }) };
  const select = {
    ownerDocument: doc, options: [], _value: initial,
    replaceChildren(...items) { this.options = items; },
    prepend(option) { this.options.unshift(option); },
    get value() { return this._value; },
    set value(next) { this._value = this.options.some(option => option.value === next) ? next : ""; },
  };
  return select;
}

const pageOne = { voices: [
  { id: "aoede", display_name: "Aoede", gender: "female", persona: "Companion", language_code: "en-US" },
  { id: "zh-cn-concierge-1", display_name: "Concierge 1", gender: "female", language_code: "zh-CN" },
  { id: "puck", display_name: "Puck", gender: "male", language_code: "en-US" },
  { display_name: "no id" },
], next_page_token: "p2" };
const pageTwo = { voices: [{ id: "achird", display_name: "Achird", gender: "female", language_code: "en-US" }] };

function pagedFetch(calls) {
  return async (url, options) => {
    calls.push({ url, key: options.headers["x-goog-api-key"] });
    return { ok: true, status: 200, json: async () => (url.includes("pageToken=p2") ? pageTwo : pageOne) };
  };
}

test("catalog is fetched page by page with the API key header and skips entries without an id", async () => {
  const calls = [];
  const voices = await fetchVoiceCatalog("KEY", { fetchImpl: pagedFetch(calls) });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.key === "KEY" && call.url.includes("type=prebuilt")));
  assert.deepEqual(voices.map(voice => voice.id), ["aoede", "zh-cn-concierge-1", "achird"]);
  assert.equal(voices[0].label, "Aoede · Companion");
  assert.deepEqual(listVoiceLanguages(voices), [{ code: "en-US", count: 2 }, { code: "zh-CN", count: 1 }]);
});

test("catalog loading reports a missing key and HTTP failures", async () => {
  await assert.rejects(fetchVoiceCatalog(""), /API key/);
  await assert.rejects(fetchVoiceCatalog("K", { fetchImpl: async () => ({ ok: false, status: 403 }) }), /403/);
});

test("the selected voice stays selectable even when it is not in the loaded list", () => {
  const select = fakeSelect();
  fillVoiceSelect(select, [{ id: "achird", label: "Achird", language: "en-US" }], "en-US", "Aoede");
  assert.equal(select.value, "Aoede");
  assert.deepEqual(select.options.map(option => option.value), ["Aoede", "achird"]);
  ensureVoiceOption(select, "Aoede");
  assert.equal(select.options.length, 2);
});

test("populating controls keeps the current voice's language and maps legacy names to API ids", async () => {
  const voiceSelect = fakeSelect("Aoede"), languageSelect = fakeSelect();
  voiceSelect.options = [{ value: "Aoede" }];
  const result = await populateVoiceControls({ apiKey: "KEY", voiceSelect, languageSelect, fetchImpl: pagedFetch([]) });
  assert.deepEqual(result, { count: 3, languages: 2 });
  assert.equal(languageSelect.value, "en-US");
  assert.equal(voiceSelect.value, "aoede");
  globalThis.Event ??= class {};
  voiceSelect.dispatchEvent = () => true;
  languageSelect._value = "zh-CN";
  languageSelect.onchange();
  assert.deepEqual(voiceSelect.options.map(option => option.value), ["zh-cn-concierge-1"]);
});

test("saved male or unknown voices fall back to the default female voice", () => {
  assert.equal(toFemaleVoice({ voice: "Puck" }), "aoede");
  assert.equal(toFemaleVoice({ voice: "Kore" }), "kore");
  assert.equal(toFemaleVoice({ voice: "de-ch-podcaster-1", femaleVoiceOnly: true }), "de-ch-podcaster-1");
});

test("both settings pages offer exactly the built-in female voices", () => {
  for (const page of ["stage.html", "index.html"]) {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), "utf8");
    const select = html.match(/<select id="voice"[^>]*>(.*?)<\/select>/)[1];
    assert.deepEqual([...select.matchAll(/value="([^"]+)"/g)].map(m => m[1]), [...BUILTIN_FEMALE_VOICES]);
  }
});
