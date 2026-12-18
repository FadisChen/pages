// Run inside the browser against the live controller on either page.
export function checkAvatar(app) {
  const { avatar, bus } = app;
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  check(avatar.loaded && avatar.sprites.size === 33, "Missing Luna sprites");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const context = canvas.getContext("2d");
  avatar.render();
  context.drawImage(avatar.canvas, 0, 0, 64, 64);
  const pixels = context.getImageData(0, 0, 64, 64).data;
  check(pixels.some((value, i) => i % 4 === 3 && value > 128), "Empty canvas");
  for (const key of avatar.sprites.keys()) {
    if (!key.endsWith("_closed")) continue;
    const emotion = key.slice(0, -7);
    bus.emit("avatar.emotion", { emotion });
    avatar.update(.05, false);
    check(avatar.layers.cur === emotion, emotion);
  }
  for (const gesture of ["nod", "shake_head", "tilt_head", "bow"]) {
    const request = { gesture, id: gesture };
    bus.emit("avatar.gesture", request);
    check(request.accepted, gesture);
    avatar.update(.05, false);
    check(!avatar.gestures.active, "Premature motion");
    bus.emit("avatar.viseme", { rms: .25 });
    avatar.update(.1, true);
    check(avatar.mouthShape > 0, "Closed mouth during speech");
    check(avatar.pose.nod || avatar.pose.lean, "Missing motion");
    bus.emit("audio.stopped");
    for (let i = 0; i < 3; i++) avatar.update(.1, false);
    check(!avatar.mouthShape && !avatar.gestures.active, "Motion after stop");
  }
  avatar.setEmotion("neutral", { immediate: true });
  return avatar.gl ? "webgl" : "2d";
}
