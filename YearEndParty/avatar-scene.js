import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import { AVATAR_EMOTIONS } from "./avatar-emotions.js";
import { AvatarGesturePlayer } from "./avatar-gestures.js";

// 單機頁（app.js）與投影端（stage.js）共用的 VRM 舞台：事件匯流排、狀態機、Lip Sync 與 Avatar 控制。

const AVATAR_MODEL = Object.freeze({ url: "../vrm/shamini.vrm", mouthIntensity: .45 });
const NATURAL_ARM_DROP = 1.25;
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
      this.bus.emit("avatar.viseme", { viseme, weight: this.currentWeight, rms: this.rms });
    }
  }
}

class VRMAvatarController {
  constructor(canvas, interactionSurface, bus) {
    this.canvas = canvas;
    this.interactionSurface = interactionSurface || canvas.parentElement || canvas;
    this.bus = bus;
    this.modelUrl = AVATAR_MODEL.url;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.vrm = null;
    this.loaded = false;
    this.loadProgress = 0;
    this.loadToken = 0;
    this.bones = {};
    this.restPose = new Map();
    this.gestures = new AvatarGesturePlayer();
    this.expressionAliases = {};
    this.tmpEuler = new THREE.Euler();
    this.tmpQuaternion = new THREE.Quaternion();
    this.basePosition = new THREE.Vector3();
    this.baseCameraTarget = new THREE.Vector3(0, 1.55, 0);
    this.viewYaw = 0;
    this.targetViewYaw = 0;
    this.dragPointerId = null;
    this.lastPointerX = 0;
    this.lastPointerY = 0;
    this.viewHandlers = null;
    this.state = STATES.IDLE;
    this.stateWeights = { idle: 1, listening: 0, thinking: 0, speaking: 0, interrupted: 0 };
    this.emotion = "neutral";
    this.emotionFrom = "neutral";
    this.emotionMix = 1;
    this.viseme = "none";
    this.mouthWeight = 0;
    this.mouthIntensity = 1;
    this.inputLevel = 0;
    this.outputLevel = 0;
    this.elapsed = 0;
    this.blinkTimer = randomBetween(2, 6);
    this.blinkProgress = 0;
    this.blinkDirection = 0;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    bus.on("avatar.state", ({ state }) => { this.state = state; });
    bus.on("avatar.gesture", (request) => { request.accepted = Boolean(this.loaded && this.gestures.queue(request.gesture, request.id)); });
    bus.on("avatar.gesture-reset", () => this.gestures.reset());
    bus.on("avatar.gesture-cancel", ({ ids }) => this.gestures.cancel(ids));
    bus.on("avatar.gesture-turn-complete", () => this.gestures.finishTurn());
    bus.on("avatar.emotion", ({ emotion }) => this.setEmotion(emotion));
    bus.on("avatar.viseme", ({ viseme, weight, rms }) => { this.viseme = viseme; this.mouthWeight = weight; this.outputLevel = clamp(rms * 3.5, 0, 1); });
    bus.on("audio.input-level", ({ level }) => { this.inputLevel += (level - this.inputLevel) * .22; });
    bus.on("audio.stopped", () => { this.mouthWeight = 0; this.viseme = "none"; this.outputLevel = 0; });
    this.bindViewControls();
    this.setupScene();
    this.loadModel();
  }
  bindViewControls() {
    const surface = this.interactionSurface;
    if (!surface?.addEventListener) return;
    const pointerDown = (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (this.dragPointerId !== null) return;
      this.dragPointerId = event.pointerId;
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
      try { surface.setPointerCapture(event.pointerId); } catch (_) { /* capture is optional */ }
      surface.classList.add("is-dragging");
      if (event.pointerType === "mouse") event.preventDefault();
    };
    const pointerMove = (event) => {
      if (this.dragPointerId !== event.pointerId) return;
      const deltaX = event.clientX - this.lastPointerX;
      const deltaY = event.clientY - this.lastPointerY;
      const horizontalIntent = event.pointerType === "mouse" || Math.abs(deltaX) >= Math.abs(deltaY);
      if (horizontalIntent) {
        this.targetViewYaw += deltaX * .008;
        event.preventDefault();
      }
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
    };
    const releasePointer = (event) => {
      if (this.dragPointerId !== event.pointerId) return;
      this.dragPointerId = null;
      try { surface.releasePointerCapture(event.pointerId); } catch (_) { /* already released */ }
      surface.classList.remove("is-dragging");
      if (event.pointerType === "mouse") event.preventDefault();
    };
    this.viewHandlers = { pointerDown, pointerMove, pointerUp: releasePointer, pointerCancel: releasePointer, lostPointerCapture: releasePointer };
    surface.addEventListener("pointerdown", pointerDown, { passive: false });
    surface.addEventListener("pointermove", pointerMove, { passive: false });
    surface.addEventListener("pointerup", releasePointer, { passive: false });
    surface.addEventListener("pointercancel", releasePointer, { passive: false });
    surface.addEventListener("lostpointercapture", releasePointer, { passive: false });
  }
  updateView(deltaTime) {
    const viewBlend = 1 - Math.exp(-deltaTime * 12);
    this.viewYaw += (this.targetViewYaw - this.viewYaw) * viewBlend;
    if (this.vrm?.scene) this.vrm.scene.rotation.y = Math.PI + this.viewYaw;
  }
  resize() {
    if (!this.renderer || !this.camera) return;
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width || 500);
    const height = Math.max(1, rect.height || 600);
    this.renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }
  setupScene() {
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.08;
      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(25, 1, .01, 100);
      this.camera.position.set(0, 1.55, 8.2);
      this.camera.lookAt(this.baseCameraTarget);

      this.scene.add(new THREE.HemisphereLight(0xc9c4ff, 0x19152e, 1.8));
      const keyLight = new THREE.DirectionalLight(0xffd6c6, 3.2);
      keyLight.position.set(-2.5, 4.5, 4);
      this.scene.add(keyLight);
      const fillLight = new THREE.DirectionalLight(0x9dacf8, 1.8);
      fillLight.position.set(3.5, 2.4, 2.5);
      this.scene.add(fillLight);
      const rimLight = new THREE.PointLight(0x86e4ce, 3.2, 8, 2);
      rimLight.position.set(0, 2.5, -1.8);
      this.scene.add(rimLight);

      const floor = new THREE.Mesh(
        new THREE.CircleGeometry(1.55, 64),
        new THREE.MeshBasicMaterial({ color: 0xff806b, transparent: true, opacity: .11, depthWrite: false })
      );
      floor.rotation.x = -Math.PI / 2;
      floor.scale.set(1, .24, 1);
      floor.position.y = .012;
      this.scene.add(floor);
      this.resize();
    } catch (error) {
      queueMicrotask(() => this.bus.emit("avatar.error", error instanceof Error ? error : new Error(String(error))));
    }
  }
  async loadModel() {
    if (!this.renderer) return;
    const requestToken = ++this.loadToken;
    this.gestures?.reset(true);
    this.loaded = false;
    this.loadProgress = 0;
    this.mouthIntensity = AVATAR_MODEL.mouthIntensity;
    if (this.vrm?.scene) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    this.vrm = null;
    this.bones = {};
    this.restPose.clear();
    this.expressionAliases = {};
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    this.bus.emit("avatar.loading", { progress: 0 });
    try {
      const gltf = await loader.loadAsync(this.modelUrl, (progress) => {
        if (requestToken !== this.loadToken) return;
        const total = Number(progress.total) || 0;
        const loaded = Number(progress.loaded) || 0;
        this.loadProgress = total ? clamp(loaded / total, 0, 1) : this.loadProgress;
        this.bus.emit("avatar.loading", { progress: this.loadProgress });
      });
      if (requestToken !== this.loadToken) { VRMUtils.deepDispose(gltf.scene); return; }
      const vrm = gltf.userData.vrm;
      if (!vrm?.scene) throw new Error(`${this.modelUrl} 沒有可顯示的 VRM scene。`);
      this.vrm = vrm;
      this.vrm.scene.rotation.y = Math.PI;
      this.scene.add(this.vrm.scene);
      this.prepareModel();
      this.loaded = true;
      this.bus.emit("avatar.ready", { expressionNames: Object.keys(this.expressionAliases).filter((name) => this.expressionAliases[name]) });
    } catch (error) {
      if (requestToken !== this.loadToken) return;
      this.loaded = false;
      this.bus.emit("avatar.error", error instanceof Error ? error : new Error(String(error)));
    }
  }
  prepareModel() {
    const box = new THREE.Box3().setFromObject(this.vrm.scene);
    const size = box.getSize(new THREE.Vector3());
    const targetHeight = 3.35;
    this.vrm.scene.scale.setScalar(targetHeight / Math.max(size.y, .01));
    const scaledBox = new THREE.Box3().setFromObject(this.vrm.scene);
    const scaledCenter = scaledBox.getCenter(new THREE.Vector3());
    this.vrm.scene.position.x -= scaledCenter.x;
    this.vrm.scene.position.y -= scaledBox.min.y;
    this.vrm.scene.position.z -= scaledCenter.z;
    this.basePosition.copy(this.vrm.scene.position);

    // targetY 稍微高於畫面中心（.83 而非 .80），讓頭頂跟畫面上緣之間留一點空間，
    // 不然原本 .80 會讓頭頂正好貼齊可視範圍上緣，看起來像被裁到。
    const targetY = targetHeight * .83;
    const visibleHeight = targetHeight * .40;
    const distance = visibleHeight / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
    this.baseCameraTarget.set(0, targetY, 0);
    this.camera.position.set(0, targetY, distance);
    this.camera.lookAt(this.baseCameraTarget);
    this.resize();
    this.resolveBones();
    this.resolveExpressions();
    this.applyExpressions();
  }
  resolveBones() {
    const humanoid = this.vrm?.humanoid;
    if (!humanoid) return;
    const getBone = (name) => humanoid.getNormalizedBoneNode?.(name) || humanoid.getRawBoneNode?.(name) || null;
    this.bones = {
      hips: getBone("hips"), spine: getBone("spine"), chest: getBone("chest"), neck: getBone("neck"), head: getBone("head"),
      leftShoulder: getBone("leftShoulder"), rightShoulder: getBone("rightShoulder"),
      leftUpperArm: getBone("leftUpperArm"), leftLowerArm: getBone("leftLowerArm"), leftHand: getBone("leftHand"),
      rightUpperArm: getBone("rightUpperArm"), rightLowerArm: getBone("rightLowerArm"),
      rightHand: getBone("rightHand"),
    };
    for (const finger of ["Index", "Middle", "Ring", "Little"]) {
      for (const segment of ["Proximal", "Intermediate", "Distal"]) {
        const name = `right${finger}${segment}`;
        this.bones[name] = getBone(name);
      }
    }
    this.bones.rightThumbMetacarpal = getBone("rightThumbMetacarpal");
    this.restPose.clear();
    for (const bone of new Set(Object.values(this.bones).filter(Boolean))) this.restPose.set(bone, bone.quaternion.clone());
  }
  resolveExpressions() {
    const manager = this.vrm?.expressionManager;
    if (!manager) return;
    const names = Object.keys(manager.expressionMap || {});
    const byNormalizedName = new Map(names.map((name) => [normalizeExpressionName(name), name]));
    const aliases = {
      neutral: ["neutral", "Neutral"], happy: ["happy", "Happy", "joy", "Joy", "smile"], sad: ["sad", "Sad"], angry: ["angry", "Angry"], surprised: ["surprised", "Surprised"],
      aa: ["aa", "A", "a", "mouthA", "mouth_aa", "vowelA"], ih: ["ih", "I", "i", "mouthI", "mouth_ih", "vowelI"], ou: ["ou", "U", "u", "mouthU", "mouth_ou", "vowelU"], ee: ["ee", "E", "e", "mouthE", "mouth_ee", "vowelE"], oh: ["oh", "O", "o", "mouthO", "mouth_oh", "vowelO"],
      blink: ["blink", "Blink", "eyesClosed"], blinkLeft: ["blinkLeft", "Blink_L", "blink_l", "eyeBlinkLeft"], blinkRight: ["blinkRight", "Blink_R", "blink_r", "eyeBlinkRight"],
    };
    this.expressionAliases = {};
    for (const [logicalName, candidates] of Object.entries(aliases)) {
      const exact = candidates.find((candidate) => names.includes(candidate) || manager.getExpression?.(candidate));
      this.expressionAliases[logicalName] = exact || candidates.map(normalizeExpressionName).map((name) => byNormalizedName.get(name)).find(Boolean) || null;
    }
  }
  setExpression(logicalName, weight) {
    const manager = this.vrm?.expressionManager;
    const expressionName = this.expressionAliases[logicalName];
    if (!manager || !expressionName) return;
    manager.setValue(expressionName, clamp(weight, 0, 1));
  }
  applyBlink() {
    if (this.expressionAliases.blink) this.setExpression("blink", this.blinkProgress);
    else {
      this.setExpression("blinkLeft", this.blinkProgress);
      this.setExpression("blinkRight", this.blinkProgress);
    }
  }
  applyExpressions() {
    if (!this.vrm?.expressionManager) return;
    for (const name of ["neutral", "happy", "sad", "angry", "surprised"]) {
      const weight = name === this.emotion ? this.emotionMix : name === this.emotionFrom ? 1 - this.emotionMix : 0;
      this.setExpression(name, name === "happy" ? weight * this.mouthIntensity : weight);
    }
    for (const name of ["aa", "ih", "ou", "ee", "oh"]) this.setExpression(name, name === this.viseme ? this.mouthWeight * this.mouthIntensity : 0);
    this.applyBlink();
  }
  applyBoneOffset(name, x = 0, y = 0, z = 0) {
    const bone = this.bones[name];
    const rest = this.restPose.get(bone);
    if (!bone || !rest) return;
    this.tmpEuler.set(x, y, z);
    this.tmpQuaternion.setFromEuler(this.tmpEuler);
    bone.quaternion.copy(rest).multiply(this.tmpQuaternion);
  }
  resetPose() {
    for (const [bone, quaternion] of this.restPose) bone.quaternion.copy(quaternion);
  }
  animatePose() {
    const t = this.elapsed;
    const listening = this.stateWeights.listening;
    const thinkingState = this.stateWeights.thinking;
    const speaking = this.stateWeights.speaking;
    const interrupted = this.stateWeights.interrupted;
    const breath = Math.sin(t * 1.52 + Math.sin(t * .17) * .2) * .018;
    const weightShift = Math.sin(t * .37 + .4) * .025 + Math.sin(t * .19 + 2.2) * .012;
    const gazeYaw = Math.sin(t * .23 + .5) * .022 + Math.sin(t * .071 + 1.8) * .018;
    const gazePitch = Math.sin(t * .29 + 2.4) * .011;
    const listeningNod = listening * Math.pow(Math.max(0, Math.sin(t * .68 - .7)), 10);
    const speechEnergy = speaking * (.25 + this.outputLevel * .75);
    const speechBeat = Math.sin(t * 2.4) + Math.sin(t * 4.1 + 1.1) * .32;
    let headPitch = breath * .35 + gazePitch + listeningNod * .035 + speechBeat * .016 * speechEnergy;
    let headYaw = gazeYaw + weightShift * .45 + Math.sin(t * .91 + .8) * .018 * speechEnergy;
    let headRoll = Math.sin(t * .31 + .8) * .016 + listening * Math.sin(t * .75) * .018;
    let bodyBob = breath * .25 + speechBeat * .005 * speechEnergy;
    headRoll += thinkingState * (Math.sin(t * .8) * .035 - .055);
    headYaw -= thinkingState * .035;
    headPitch += interrupted * .025;

    const shoulderSway = weightShift * .32 + breath * .18;
    const armDrift = Math.sin(t * .53 + .4) * .018 + Math.sin(t * .21 + 2) * .009;
    const elbowRelax = .05 + Math.sin(t * .47 + 1.5) * .012;
    this.applyBoneOffset("hips", 0, weightShift * .2, weightShift * .12);
    this.applyBoneOffset("spine", breath * .18 - listening * .008, weightShift * .22, -weightShift * .12);
    this.applyBoneOffset("chest", breath * .45 + speechBeat * .006 * speechEnergy, weightShift * .42, weightShift * .2);
    this.applyBoneOffset("leftShoulder", 0, 0, shoulderSway);
    this.applyBoneOffset("rightShoulder", 0, 0, shoulderSway * .72);
    this.applyBoneOffset("neck", headPitch * .35, headYaw * .35, headRoll * .35);
    this.applyBoneOffset("head", headPitch, headYaw, headRoll);
    this.applyBoneOffset("leftUpperArm", 0, 0, NATURAL_ARM_DROP + armDrift - weightShift * .16);
    this.applyBoneOffset("leftLowerArm", -elbowRelax, 0, 0);
    this.applyBoneOffset("rightUpperArm", 0, 0, -NATURAL_ARM_DROP + armDrift * .76 + weightShift * .13);
    this.applyBoneOffset("rightLowerArm", -elbowRelax, 0, 0);
    if (this.vrm.scene) {
      this.vrm.scene.position.x = this.basePosition.x + weightShift * .018;
      this.vrm.scene.position.y = this.basePosition.y + bodyBob;
    }
  }
  setEmotion(emotion) {
    if (!EMOTIONS.includes(emotion) || emotion === this.emotion) return;
    this.emotionFrom = this.emotion;
    this.emotion = emotion;
    this.emotionMix = 0;
  }
  update(deltaTime, playing = false) {
    this.elapsed += deltaTime;
    this.updateView(deltaTime);
    const stateBlend = 1 - Math.exp(-deltaTime * 4.5);
    for (const state of Object.values(STATES)) this.stateWeights[state] += ((state === this.state ? 1 : 0) - this.stateWeights[state]) * stateBlend;
    if (this.emotionMix < 1) this.emotionMix = Math.min(1, this.emotionMix + deltaTime / .3);
    this.updateBlink(deltaTime);
    if (this.loaded) {
      this.resetPose();
      this.animatePose(deltaTime);
      for (const [name, angles] of Object.entries(this.gestures?.update(deltaTime, playing) || {})) {
        const bone = this.bones[name];
        if (!bone) continue;
        this.tmpEuler.set(...angles);
        this.tmpQuaternion.setFromEuler(this.tmpEuler);
        bone.quaternion.multiply(this.tmpQuaternion);
      }
      this.applyExpressions();
      this.vrm.update?.(deltaTime);
    }
    if (this.renderer && this.scene && this.camera) this.renderer.render(this.scene, this.camera);
  }
  updateBlink(deltaTime) {
    this.blinkTimer -= deltaTime;
    if (this.blinkDirection === 0 && this.blinkTimer <= 0) { this.blinkDirection = 1; this.blinkTimer = .075; }
    if (this.blinkDirection === 1) { this.blinkProgress = Math.min(1, this.blinkProgress + deltaTime / .075); if (this.blinkProgress >= 1) { this.blinkDirection = -1; this.blinkTimer = .075; } }
    else if (this.blinkDirection === -1) { this.blinkProgress = Math.max(0, this.blinkProgress - deltaTime / .075); if (this.blinkProgress <= 0) { this.blinkDirection = 0; this.blinkTimer = randomBetween(2, 6); } }
  }
  dispose() {
    this.loadToken++;
    this.loaded = false;
    const surface = this.interactionSurface;
    if (surface && this.viewHandlers) {
      surface.removeEventListener("pointerdown", this.viewHandlers.pointerDown);
      surface.removeEventListener("pointermove", this.viewHandlers.pointerMove);
      surface.removeEventListener("pointerup", this.viewHandlers.pointerUp);
      surface.removeEventListener("pointercancel", this.viewHandlers.pointerCancel);
      surface.removeEventListener("lostpointercapture", this.viewHandlers.lostPointerCapture);
    }
    this.dragPointerId = null;
    this.resizeObserver.disconnect();
    if (this.scene) VRMUtils.deepDispose(this.scene);
    this.scene = null;
    this.vrm = null;
    this.renderer?.dispose();
    this.renderer = null;
  }
}

function bandAverage(data, start, end) { let total = 0; let count = 0; for (let index = start; index < Math.min(end, data.length); index += 1) { total += data[index]; count += 1; } return count ? total / count : 0; }
function classifyViseme(low, mid, high) { if (low > mid * 1.2 && low > high * 1.15) return "ou"; if (high > mid * 1.1) return high > low * 1.3 ? "ee" : "ih"; if (mid > low * 1.16) return "aa"; return "oh"; }
function normalizeExpressionName(name) { return String(name).replace(/[^a-z0-9]/gi, "").toLowerCase(); }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function randomBetween(min, max) { return min + Math.random() * (max - min); }
function formatClock(seconds) { return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`; }

export { EMOTIONS, STATES, STATE_LABELS, EventBus, AvatarStateMachine, LipSyncEngine, VRMAvatarController, formatClock };
