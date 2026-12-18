const AVATAR_GESTURES = Object.freeze([
  "nod",
  "shake_head",
  "tilt_head",
  "bow",
]);

const AVATAR_GESTURE_TOOL = Object.freeze({
  name: "play_avatar_gesture",
  behavior: "NON_BLOCKING",
  description: "依照自己即將說出的內容選擇一個自然動作：肯定用 nod，否定用 shake_head，疑問思考用 tilt_head，道謝或道歉用 bow。每個回覆最多一次，沒有適合情境就不呼叫。",
  parameters: {
    type: "OBJECT",
    properties: { gesture: { type: "STRING", enum: AVATAR_GESTURES } },
    required: ["gesture"],
  },
});

function normalizeAvatarGesture(args) {
  if (!args || typeof args !== "object" || Array.isArray(args) || !AVATAR_GESTURES.includes(args.gesture)) {
    return { ok: false, error: `請使用支援的 gesture：${AVATAR_GESTURES.join("、")}。` };
  }
  return { ok: true, gesture: args.gesture };
}

const smooth = value => { const x = Math.max(0, Math.min(1, value)); return x * x * (3 - 2 * x); };
const GESTURE_MOTIONS = {
  nod: { duration: 1.3, motion: (t, env) => ({ nod: 4.5 * env * (0.5 - 0.5 * Math.cos(Math.PI * 4 * t)), lean: 0 }) },
  shake_head: { duration: 1.4, motion: (t, env) => ({ nod: 0, lean: 0.007 * env * Math.sin(Math.PI * 6 * t) }) },
  tilt_head: { duration: 1.8, motion: (t, env) => ({ nod: 0.8 * env, lean: 0.011 * Math.min(1, env * 1.6) }) },
  bow: { duration: 1.9, motion: (t, env) => ({ nod: 8 * env, lean: 0 }) },
};

class AvatarGesturePlayer {
  constructor() { this.pending = null; this.active = null; }
  queue(gesture, id) {
    if (!AVATAR_GESTURES.includes(gesture) || this.pending || this.active) return false;
    this.pending = { gesture, id, wait: 0 };
    return true;
  }
  reset(immediate = false) {
    this.pending = null;
    if (immediate) this.active = null;
    else if (this.active && this.active.release === undefined) this.active.release = 0;
  }
  cancel(ids) {
    if (!Array.isArray(ids)) return;
    if (ids.includes(this.pending?.id)) this.pending = null;
    if (ids.includes(this.active?.id)) this.reset();
  }
  finishTurn() { if (this.pending) this.pending.finished = true; }
  update(dt, playing) {
    if (this.pending) {
      this.pending.wait += dt;
      if (this.pending.wait > 8 || (this.pending.finished && !playing)) this.pending = null;
      else if (playing) { this.active = { ...this.pending, time: 0 }; this.pending = null; }
    }
    if (!this.active) return {};
    const active = this.active;
    if (!playing && active.release === undefined) active.release = 0;
    if (active.release !== undefined) active.release += dt;
    else active.time += dt;
    if (active.time >= GESTURE_MOTIONS[active.gesture].duration || active.release >= .25) { this.active = null; return {}; }
    const { duration, motion } = GESTURE_MOTIONS[active.gesture];
    const t = active.time / duration;
    const { nod, lean } = motion(t, Math.sin(Math.PI * t));
    const fade = active.release === undefined ? 1 : 1 - smooth(active.release / .25);
    return { nod: nod * fade, lean: lean * fade };
  }
}

export { AVATAR_GESTURES, AVATAR_GESTURE_TOOL, normalizeAvatarGesture, AvatarGesturePlayer };
