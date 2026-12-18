import { AVATAR_EMOTIONS } from "./avatar-emotions.js";
const STATES = Object.freeze({ IDLE: "idle", LISTENING: "listening", THINKING: "thinking", SPEAKING: "speaking", INTERRUPTED: "interrupted" });
const EMOTIONS = AVATAR_EMOTIONS;
const STATE_LABELS = Object.freeze({ idle: "待機中", listening: "聆聽中", thinking: "思考中", speaking: "主持中", interrupted: "被打斷" });

class EventBus {
  constructor() { this.listeners = new Map(); }
  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.listeners.get(event)?.delete(handler);
  }
  emit(event, data) {
    for (const handler of [...(this.listeners.get(event) || [])]) handler(data);
  }
}

class AvatarStateMachine {
  constructor(bus) {
    this.bus = bus;
    this.state = STATES.IDLE;
    this.transitions = {
      [STATES.IDLE]: new Set([STATES.LISTENING]),
      [STATES.LISTENING]: new Set([STATES.THINKING, STATES.IDLE, STATES.INTERRUPTED, STATES.SPEAKING]),
      [STATES.THINKING]: new Set([STATES.SPEAKING, STATES.LISTENING, STATES.IDLE, STATES.INTERRUPTED]),
      [STATES.SPEAKING]: new Set([STATES.IDLE, STATES.INTERRUPTED]),
      [STATES.INTERRUPTED]: new Set([STATES.LISTENING, STATES.IDLE]),
    };
  }
  getState() { return this.state; }
  transition(next) {
    if (next === this.state) return true;
    if (!this.transitions[this.state]?.has(next)) return false;
    const previous = this.state;
    this.state = next;
    this.bus.emit("avatar.state", { previous, state: next });
    return true;
  }
  toListening() {
    if (this.state === STATES.LISTENING) return;
    if (this.state === STATES.IDLE || this.state === STATES.INTERRUPTED) this.transition(STATES.LISTENING);
    else if (this.state === STATES.SPEAKING || this.state === STATES.THINKING) { this.transition(STATES.INTERRUPTED); this.transition(STATES.LISTENING); }
  }
  toThinking() {
    if (this.state === STATES.LISTENING) this.transition(STATES.THINKING);
    else if (this.state === STATES.IDLE) { this.transition(STATES.LISTENING); this.transition(STATES.THINKING); }
  }
  toSpeaking() {
    if (this.state === STATES.THINKING || this.state === STATES.LISTENING) this.transition(STATES.SPEAKING);
  }
  toIdle() {
    if (this.state === STATES.SPEAKING || this.state === STATES.LISTENING || this.state === STATES.THINKING || this.state === STATES.INTERRUPTED) this.transition(STATES.IDLE);
  }
}

class LipSyncEngine {
  constructor(audioPlayer, bus) {
    this.audioPlayer = audioPlayer;
    this.bus = bus;
    this.analyser = null;
    this.timeData = null;
    this.frequencyData = null;
    this.currentWeight = 0;
    this.currentViseme = "none";
    this.rms = 0;
    this.previewUntil = 0;
    this.previewPhase = 0;
    this.lastEmit = 0;
  }
  attach() {
    this.analyser = this.audioPlayer.getAnalyser();
    if (this.analyser) { this.timeData = new Uint8Array(this.analyser.fftSize); this.frequencyData = new Uint8Array(this.analyser.frequencyBinCount); }
  }
  preview(duration = 5400) { this.previewUntil = performance.now() + duration; this.previewPhase = 0; }
  reset() { this.currentWeight = 0; this.currentViseme = "none"; this.rms = 0; this.previewUntil = 0; this.bus.emit("avatar.viseme", { viseme: "none", weight: 0, rms: 0 }); }
  update(deltaTime) {
    let targetWeight = 0;
    let viseme = "none";
    let rawRms = 0;
    const now = performance.now();
    if (now < this.previewUntil) {
      this.previewPhase += deltaTime * 5.2;
      const cadence = Math.sin(this.previewPhase) * .5 + .5;
      targetWeight = .24 + cadence * .62;
      viseme = ["aa", "ih", "ou", "ee", "oh"][Math.floor(this.previewPhase * .62) % 5];
      rawRms = targetWeight / 2;
    } else if (this.analyser && this.audioPlayer.isPlaying()) {
      this.analyser.getByteTimeDomainData(this.timeData);
      this.analyser.getByteFrequencyData(this.frequencyData);
      let sum = 0;
      for (const value of this.timeData) { const sample = (value - 128) / 128; sum += sample * sample; }
      rawRms = Math.sqrt(sum / this.timeData.length);
      if (rawRms > .018) {
        const low = bandAverage(this.frequencyData, 2, 11);
        const mid = bandAverage(this.frequencyData, 11, 34);
        const high = bandAverage(this.frequencyData, 34, 105);
        viseme = classifyViseme(low, mid, high);
        targetWeight = clamp((rawRms - .018) * 4.4, 0, 1);
      }
    }
    const factor = targetWeight > this.currentWeight ? .38 : .18;
    this.currentWeight += (targetWeight - this.currentWeight) * factor;
    if (this.currentWeight < .012) { this.currentWeight = 0; viseme = "none"; }
    this.rms += (rawRms - this.rms) * .28;
    this.currentViseme = viseme;
    if (now - this.lastEmit > 15 || viseme === "none") {
      this.lastEmit = now;
      this.bus.emit("avatar.viseme", { viseme, weight: this.currentWeight, rms: this.rms, rawRms });
    }
  }
}

function bandAverage(data, start, end) { let total = 0; let count = 0; for (let index = start; index < Math.min(end, data.length); index += 1) { total += data[index]; count += 1; } return count ? total / count : 0; }
function classifyViseme(low, mid, high) { if (low > mid * 1.2 && low > high * 1.15) return "ou"; if (high > mid * 1.1) return high > low * 1.3 ? "ee" : "ih"; if (mid > low * 1.16) return "aa"; return "oh"; }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function formatClock(seconds) { return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`; }

export { EMOTIONS, STATES, STATE_LABELS, EventBus, AvatarStateMachine, LipSyncEngine, formatClock };
