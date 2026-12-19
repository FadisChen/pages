import { AVATAR_EMOTIONS, AVATAR_EMOTION_HOLD_SECONDS } from "./avatar-emotions.js";
import { LipLevel, LunaGeometry, LunaLayers, LunaMesh, LunaMotion, lipShape, mouthLimit, OWN_TALK, selectFace, selectMouth } from "./luna-motion.js";
import { AvatarGesturePlayer } from "./avatar-gestures.js";

const DEFAULT_STATE = "idle";
const { W, H } = LunaGeometry;
export const LUNA_SPRITE_KEYS = Object.freeze([...new Set([
  ...AVATAR_EMOTIONS.flatMap((name) => [`${name}_closed`, `${name}_blink`]),
  "neutral_look_left", "neutral_look_right",
  ...["neutral", ...OWN_TALK].flatMap(face => [1, 2, 3].map(shape => selectMouth(face, shape))),
])]);
// How long after the last words heard from the user she keeps listening attentively.
const USER_SPEECH_LINGER_SECONDS = 1.2;
// Gesture curves were made for a chest pivot on a 1163px-wide portrait; the mesh turns the head at the neck.
const GESTURE_NOD_SCALE = 0.35;
const GESTURE_LEAN_TO_DEG = (180 / Math.PI) * 2.2;

export class LunaAvatarController {
  constructor(canvas, bus) {
    this.canvas = canvas;
    this.bus = bus;
    this.gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true });
    this.context = this.gl ? null : canvas.getContext("2d", { alpha: true });
    this.texture = createCanvas(W, H);
    this.paint = this.texture.getContext("2d");
    this.sprites = new Map();
    this.mesh = new LunaMesh();
    this.moved = Float32Array.from(this.mesh.rest);
    this.clip = new Float32Array(this.mesh.rest.length);
    this.motion = new LunaMotion();
    this.layers = new LunaLayers("neutral");
    this.lip = new LipLevel();
    this.loaded = false;
    this.state = DEFAULT_STATE;
    this.emotion = "neutral";
    this.emotionHoldUntil = 0;
    this.emotionReleaseAt = null;
    this.elapsed = 0;
    this.rms = 0;
    this.outputLevel = 0;
    this.mouthShape = 0;
    this.gestures = new AvatarGesturePlayer();
    this.pose = {};
    this.userSpeakingUntil = 0;
    this.blink = 0;
    this.subscriptions = [
      bus.on("avatar.state", ({ state }) => this.setState(state)),
      bus.on("avatar.emotion", ({ emotion }) => this.setEmotion(emotion)),
      bus.on("avatar.viseme", ({ rms, rawRms = rms }) => {
        this.rms = rawRms;
        this.outputLevel = clamp(rms * 3.5, 0, 1);
      }),
      bus.on("audio.input-level", ({ level }) => {
        if (level > .02) this.userSpeakingUntil = this.elapsed + USER_SPEECH_LINGER_SECONDS;
      }),
      bus.on("audio.stopped", () => {
        this.rms = this.outputLevel = this.mouthShape = 0;
        this.lip.reset();
        this.gestures.reset();
      }),
      bus.on("avatar.gesture", request => {
        request.accepted = this.loaded && this.gestures.queue(request.gesture, request.id);
      }),
      bus.on("avatar.gesture-reset", () => this.gestures.reset()),
      bus.on("avatar.gesture-cancel", ({ ids }) => this.gestures.cancel(ids)),
      bus.on("avatar.gesture-turn-complete", () => this.gestures.finishTurn()),
    ];
    this.drawnKey = "";
    this.textureDirty = false;
    this.motionMedia = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    this.reducedMotion = Boolean(this.motionMedia?.matches);
    this.motionListener = () => { this.reducedMotion = Boolean(this.motionMedia?.matches); };
    this.motionMedia?.addEventListener?.("change", this.motionListener);
    this.contextLost = (event) => { event.preventDefault(); this.program = null; };
    this.contextRestored = () => { this.initGl(); this.render(); };
    canvas.addEventListener("webglcontextlost", this.contextLost);
    canvas.addEventListener("webglcontextrestored", this.contextRestored);
    if (this.gl) this.initGl();
    this.resizeObserver = globalThis.ResizeObserver ? new ResizeObserver(() => this.resize()) : null;
    this.resizeObserver?.observe(canvas);
    this.resize();
  }

  async load() {
    const baseUrl = new URL("./avatars/luna/", import.meta.url);
    const token = (this.loadToken || 0) + 1;
    this.loadToken = token;
    this.loaded = false;
    this.bus.emit("avatar.loading", { progress: 0 });
    try {
      let done = 0;
      const entries = await Promise.all(LUNA_SPRITE_KEYS.map(async (key) => {
        const image = await loadImage(new URL(`${key}.webp`, baseUrl).href);
        if (token !== this.loadToken) return;
        this.bus.emit("avatar.loading", { progress: ++done / LUNA_SPRITE_KEYS.length });
        return [key, alignMouth(key, image)];
      }));
      if (token !== this.loadToken) return false;
      this.sprites = new Map(entries);
      this.loaded = true;
      this.drawnKey = "";
      this.compose();
      this.render();
      this.bus.emit("avatar.ready");
      return true;
    } catch (error) {
      if (token === this.loadToken) this.bus.emit("avatar.error", error);
      return false;
    }
  }

  setState(state) {
    const next = state || DEFAULT_STATE;
    if (next === this.state) return;
    if (this.state === "idle" && next === "thinking" && !this.reducedMotion) this.motion.wake();
    this.state = next;
  }

  setEmotion(emotion, { immediate = false } = {}) {
    if (!AVATAR_EMOTIONS.includes(emotion)) return;
    if (emotion === "neutral" && !immediate && this.elapsed < this.emotionHoldUntil) {
      this.emotionReleaseAt = this.emotionHoldUntil;
      return;
    }
    this.emotionHoldUntil = emotion === "neutral" ? 0 : this.elapsed + AVATAR_EMOTION_HOLD_SECONDS;
    this.emotionReleaseAt = null;
    this.emotion = emotion;
  }

  update(deltaTime, isSpeaking = false) {
    const dt = clamp(deltaTime, 0, 0.1);
    this.elapsed += dt;
    if (this.emotionReleaseAt !== null) {
      if (isSpeaking) this.emotionReleaseAt = Math.max(this.emotionReleaseAt, this.elapsed + 1.8);
      else if (this.elapsed >= this.emotionReleaseAt) this.setEmotion("neutral", { immediate: true });
    }
    const listening = this.state === "listening" && !isSpeaking && this.elapsed < this.userSpeakingUntil;
    this.pose = this.gestures.update(dt, isSpeaking);
    const level = isSpeaking ? this.lip.next(this.rms, dt) : 0;
    if (!isSpeaking) this.lip.reset();
    this.mouthShape = isSpeaking ? lipShape(level, this.mouthShape) : 0;
    const face = selectFace({
      emotion: this.emotion, listening, searching: this.state === "thinking", speaking: isSpeaking,
    });
    this.motion.step(dt, this.elapsed * 1000, {
      listening,
      thinking: this.state === "thinking",
      speaking: isSpeaking,
      level,
    });
    // Only a calm, silent, neutral face looks around.
    const idleGaze = !this.reducedMotion && !isSpeaking && !listening && face === "neutral" &&
      (this.state === "idle" || this.state === "listening");
    this.layers.step(dt, face, Math.min(this.mouthShape, mouthLimit(face)), this.motion.gazeDir(idleGaze));
    this.blink = this.reducedMotion ? 0 : this.motion.blinkAmount;
    this.compose();
    this.render();
  }

  /** Layers the face sprites into the texture; skipped while nothing visible changed. */
  compose() {
    if (!this.loaded) return;
    const layers = this.layers;
    const q = (value) => Math.round(value * 255);
    const key = [layers.cur, layers.prev, q(layers.fade), q(layers.mouth), q(layers.look), layers.lookDir, q(this.blink)].join();
    if (key === this.drawnKey) return;
    this.drawnKey = key;
    this.textureDirty = true;
    const context = this.paint;
    context.clearRect(0, 0, W, H);
    const over = (name, alpha) => {
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = alpha;
      context.drawImage(this.sprites.get(name), 0, 0);
    };
    // previous * (1 - t) + current * t. Stacking a half-transparent copy would thicken the soft hair edges.
    const mix = (name, alpha) => {
      context.globalCompositeOperation = "destination-out";
      context.globalAlpha = alpha;
      context.fillStyle = "#000";
      context.fillRect(0, 0, W, H);
      context.globalCompositeOperation = "lighter";
      context.drawImage(this.sprites.get(name), 0, 0);
    };
    if (layers.fade < 1) {
      over(`${layers.prev}_closed`, 1);
      mix(`${layers.cur}_closed`, layers.crossfade);
    } else over(`${layers.cur}_closed`, 1);
    if (layers.look > 0.003) mix(layers.lookDir < 0 ? "neutral_look_left" : "neutral_look_right", layers.look);
    if (this.blink > 0.003) mix(`${layers.cur}_blink`, this.blink);
    // Draw the lower level opaque so the closed lips cannot bleed through.
    const lower = Math.floor(layers.mouth);
    const fraction = layers.mouth - lower;
    if (lower) over(selectMouth(layers.cur, lower), 1);
    if (fraction > 0.003) over(selectMouth(layers.cur, lower + 1), fraction);
    context.globalAlpha = 1;
    context.globalCompositeOperation = "source-over";
  }

  initGl() {
    const gl = this.gl;
    const shader = (type, source) => {
      const result = gl.createShader(type);
      gl.shaderSource(result, source);
      gl.compileShader(result);
      return result;
    };
    const program = gl.createProgram();
    const shaders = [
      shader(gl.VERTEX_SHADER, "attribute vec2 p;attribute vec2 u;varying vec2 v;void main(){v=u;gl_Position=vec4(p,0.,1.);}"),
      shader(gl.FRAGMENT_SHADER, "precision mediump float;uniform sampler2D s;varying vec2 v;void main(){gl_FragColor=texture2D(s,v);}"),
    ];
    for (const item of shaders) gl.attachShader(program, item);
    gl.linkProgram(program);
    for (const item of shaders) gl.deleteShader(item);
    this.program = program;
    this.positionLocation = gl.getAttribLocation(program, "p");
    this.uvLocation = gl.getAttribLocation(program, "u");
    const uv = this.mesh.rest.map((value, i) => value / (i % 2 ? H : W));
    const indices = this.mesh.indices();
    this.indexCount = indices.length;
    this.uvBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    this.indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    this.positionBuffer = gl.createBuffer();
    this.glTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.glTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textureDirty = true;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
    const width = Math.round(Math.max(1, rect.width || 500) * dpr);
    const height = Math.round(Math.max(1, rect.height || 600) * dpr);
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.render();
  }

  render() {
    if (!this.loaded) return;
    const { width, height } = this.canvas;
    const scale = Math.min(width / W, height / H) * 0.98;
    const left = (width - W * scale) / 2;
    const top = (height - H * scale) / 2;
    if (!this.gl) {
      this.context.clearRect(0, 0, width, height);
      this.context.drawImage(this.texture, left, top, W * scale, H * scale);
      return;
    }
    if (!this.program) return;
    const gl = this.gl;
    if (this.reducedMotion) this.moved.set(this.mesh.rest);
    else this.mesh.deform(this.gestureMotion(), this.moved);
    for (let i = 0; i < this.moved.length; i += 2) {
      this.clip[i] = (left + this.moved[i] * scale) / width * 2 - 1;
      this.clip[i + 1] = 1 - (top + this.moved[i + 1] * scale) / height * 2;
    }
    // A controller that replaces this one shares the canvas context, so bind everything on each draw.
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
    gl.enableVertexAttribArray(this.uvLocation);
    gl.vertexAttribPointer(this.uvLocation, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.clip, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.positionLocation);
    gl.vertexAttribPointer(this.positionLocation, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindTexture(gl.TEXTURE_2D, this.glTexture);
    if (this.textureDirty) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.texture);
      this.textureDirty = false;
    }
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
  }

  gestureMotion() {
    if (!this.pose.nod && !this.pose.lean) return this.motion;
    const { nod, lean } = this.pose;
    const { rotDeg, txPx, tyPx, lookX, lookY, hairExtraDeg, hairXPx, breath, breathLiftPx, shiftXPx } = this.motion;
    return {
      rotDeg: rotDeg + lean * GESTURE_LEAN_TO_DEG,
      tyPx: tyPx + nod * GESTURE_NOD_SCALE,
      txPx, lookX, lookY, hairExtraDeg, hairXPx, breath, breathLiftPx, shiftXPx,
    };
  }

  dispose() {
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.loadToken = (this.loadToken || 0) + 1;
    this.resizeObserver?.disconnect();
    this.motionMedia?.removeEventListener?.("change", this.motionListener);
    this.canvas.removeEventListener("webglcontextlost", this.contextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.contextRestored);
    if (this.gl && this.program) {
      this.gl.deleteProgram(this.program);
      this.gl.deleteTexture(this.glTexture);
      for (const buffer of [this.uvBuffer, this.indexBuffer, this.positionBuffer]) this.gl.deleteBuffer(buffer);
      this.program = null;
    }
    this.sprites = new Map();
    this.loaded = false;
  }
}

// Corner landmarks [left x, left y, right x, right y, upper lip y] of the surprised frames in the 400 x 504 sprites.
// Keep a little natural width change relative to the resting smile.
const MOUTH_CORNERS = {
  surprised_small: [190, 209, 221, 206, 198],
  surprised_mid: [190, 210, 220, 207, 200],
  surprised_large: [192, 210, 221, 208, 199],
};

function alignMouth(key, sprite) {
  if (!MOUTH_CORNERS[key]) return sprite;
  const [x1, y1, x2, y2, upperLip] = MOUTH_CORNERS[key];
  const [left, leftY, right, rightY] = [190, 209, 221, 205];
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  const scale = (right - left) / (x2 - x1);
  // Register each strip once on load. Taper the lift toward the centre so
  // opening the jaw does not pull the upper lip or the teeth up with it.
  for (let x = 168; x < 244; x++) {
    const t = (x - left) / (right - left) * 2 - 1;
    const edge = Math.min(1, t * t);
    const dy = (t < 0 ? leftY - y1 : rightY - y2) * edge + (199 - upperLip) * (1 - edge);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, 0, 1, H);
    ctx.clip();
    ctx.drawImage(sprite, left - x1 * scale, dy, W * scale, H);
    ctx.restore();
  }
  return canvas;
}

function createCanvas(width, height) {
  const canvas = globalThis.OffscreenCanvas ? new OffscreenCanvas(width, height) : document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function loadImage(src) {
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  await image.decode();
  return image;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
