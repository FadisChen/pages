import test from "node:test";
import assert from "node:assert/strict";
import { AvatarGesturePlayer, AVATAR_GESTURES, normalizeAvatarGesture } from "../avatar-gestures.js";

test("invalid gesture arguments cannot select arbitrary animations", () => {
  for (const args of [null, [], "nod", {}, { gesture: "dance" }]) assert.equal(normalizeAvatarGesture(args).ok, false);
  for (const gesture of AVATAR_GESTURES) assert.equal(normalizeAvatarGesture({ gesture }).ok, true);
});

test("gestures wait for speech and expire if speech never arrives", () => {
  const player = new AvatarGesturePlayer();
  player.queue("nod", "one");
  assert.deepEqual(player.update(1, false), {});
  assert.equal(player.active, null);
  assert.ok(Object.keys(player.update(.1, true)).includes("nod"));
  player.reset(true);
  player.queue("bow", "two");
  assert.deepEqual(player.update(9, false), {});
  assert.equal(player.pending, null);
});

test("a completed turn keeps queued speech gestures but drops silent ones", () => {
  for (const playing of [false, true]) {
    const player = new AvatarGesturePlayer();
    player.queue("nod", "one");
    player.finishTurn();
    player.update(.1, playing);
    assert.equal(Boolean(player.active), playing);
    assert.equal(player.pending, null);
  }
});

test("only head motions are available and settle after playback", () => {
  assert.deepEqual(AVATAR_GESTURES, ["nod", "shake_head", "tilt_head", "bow"]);
  for (const gesture of ["wave", "present", "shrug", "hand_on_chest", "salute"]) {
    assert.equal(normalizeAvatarGesture({ gesture }).ok, false);
  }
  for (const gesture of AVATAR_GESTURES) {
    const player = new AvatarGesturePlayer();
    player.queue(gesture, gesture);
    let moved = false;
    for (let i = 0; i < 120; i++) {
      const { nod = 0, lean = 0 } = player.update(1 / 60, true);
      assert.ok(Math.abs(nod) <= 8 && Math.abs(lean) <= .012);
      moved ||= gesture === "shake_head" ? lean !== 0 : nod > 0;
    }
    assert.ok(moved, gesture);
    assert.equal(player.active, null);
  }
});

test("cancelling a matching tool call fades the active motion", () => {
  const player = new AvatarGesturePlayer();
  player.queue("bow", "one");
  const { nod } = player.update(.8, true);
  player.cancel(["one"]);
  const fade = player.update(.1, true);
  assert.ok(fade.nod > 0 && fade.nod < nod);
  assert.deepEqual(player.update(.16, true), {});
});
