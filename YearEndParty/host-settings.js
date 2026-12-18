import { toFemaleVoice } from "./voice-list.js";

export function storeSettings(name, settings, remember) {
  const { apiKey, ...preferences } = settings;
  localStorage.setItem(name, JSON.stringify({ ...preferences, remember }));
  sessionStorage.removeItem(name);
  const key = name + ".apiKey";
  sessionStorage.removeItem(key);
  localStorage.removeItem(key);
  if (apiKey) (remember ? localStorage : sessionStorage).setItem(key, apiKey);
}

export function readSettings(name, defaults) {
  try {
    const saved = { ...defaults, ...JSON.parse(sessionStorage.getItem(name)), ...JSON.parse(localStorage.getItem(name)) };
    const key = name + ".apiKey";
    const apiKey = sessionStorage.getItem(key) || saved.apiKey || localStorage.getItem(key) || "";
    const settings = { voice: toFemaleVoice(saved), femaleVoiceOnly: true, userSystemPrompt: saved.userSystemPrompt || defaults.userSystemPrompt, apiKey, remember: !!saved.remember };
    if (saved.apiKey || (!saved.remember && localStorage.getItem(key))) storeSettings(name, settings, false);
    return settings;
  } catch { return { ...defaults }; }
}
