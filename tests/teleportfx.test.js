// Tests for behavior_packs/modpack_bp/scripts/teleportfx.js (the teleport camera flight), against the fake
// @minecraft/server in tests/mocks (run in a browser via tests/run.html).

export function runTeleportFxTests({ fx, mc, config }) {
  const fails = [];
  const check = (name, ok) => {
    if (!ok) fails.push(name);
  };
  const near = (a, b) => Math.abs(a - b) < 1e-9;

  // Glide time grows with distance, within its limits.
  check("short glide uses the minimum", fx.glideSeconds(10) === fx.GLIDE_MIN_SECONDS);
  check("long glide uses the maximum", fx.glideSeconds(100000) === fx.GLIDE_MAX_SECONDS);
  check("mid glide scales", near(fx.glideSeconds(800), 800 / fx.GLIDE_BLOCKS_PER_SECOND));
  check("bad distance is safe", fx.glideSeconds(NaN) === fx.GLIDE_MIN_SECONDS);

  // The path: three steps up looking down, a glide at the top height, then down to the player's own view.
  const from = { x: 10, y: 70, z: -5 };
  const pull = fx.pullSteps(from, 33);
  check("three pull-out steps", pull.length === 3);
  check("pull-out heights rise", pull.every((s, i) => near(s.location.y, from.y + fx.STAGE_HEIGHTS[i])) && pull[2].location.y > pull[0].location.y);
  check("pull-out stays above the start", pull.every((s) => s.location.x === from.x && s.location.z === from.z));
  check("pull-out looks down, same facing", pull.every((s) => s.rotation.x === 90 && s.rotation.y === 33));
  const glide = fx.glideStep(from, { x: 410, z: -5 }, 33);
  check("glide ends above the destination at the top height", glide.location.x === 410 && glide.location.z === -5 && near(glide.location.y, pull[2].location.y));
  check("glide time from its distance", near(glide.seconds, fx.glideSeconds(400)));
  const eye = { x: 410.5, y: 81.6, z: -4.5 };
  const drop = fx.dropSteps(eye, { x: 12, y: 33 });
  check("three drop-in steps", drop.length === 3);
  check("drop-in heights fall", drop[0].location.y > drop[1].location.y && drop[1].location.y > drop[2].location.y);
  const last = drop[drop.length - 1];
  check("ends exactly at the eye", last.location.x === eye.x && last.location.y === eye.y && last.location.z === eye.z);
  check("ends with the player's own view", last.rotation.x === 12 && last.rotation.y === 33);

  // A fake player that records camera, input and teleport calls.
  const fakePlayer = (withCamera = true) => {
    const log = { cams: [], cleared: 0, input: {}, moved: 0, sounds: [] };
    const p = {
      id: `fx${Math.random()}`,
      isValid: true,
      log,
      getHeadLocation: () => ({ x: 0.5, y: 65.6, z: 0.5 }),
      getRotation: () => ({ x: 10, y: 45 }),
      playSound: (id) => log.sounds.push(id),
      inputPermissions: { setPermissionCategory: (c, on) => (log.input[c] = on) },
    };
    if (withCamera)
      p.camera = {
        setCamera: (preset, opts) => log.cams.push({ preset, opts }),
        clear: () => log.cleared++,
      };
    return p;
  };
  const C = mc.InputPermissionCategory;

  // No camera API: just teleports, straight away.
  {
    mc.system.pending.length = 0;
    const p = fakePlayer(false);
    let done = 0;
    fx.fly(p, { x: 100, z: 0 }, () => p.log.moved++, { done: () => done++ });
    check("no camera: moves at once", p.log.moved === 1 && done === 1 && mc.system.pending.length === 0);
  }

  // Animation turned off in config: same.
  {
    mc.system.pending.length = 0;
    const was = config.teleportAnimation;
    config.teleportAnimation = false;
    const p = fakePlayer();
    fx.fly(p, { x: 100, z: 0 }, () => p.log.moved++);
    config.teleportAnimation = was;
    check("animation off: moves at once, camera untouched", p.log.moved === 1 && p.log.cams.length === 0);
  }

  // Full flight.
  {
    mc.system.pending.length = 0;
    const p = fakePlayer();
    let done = 0;
    let movedBeforeGlide = false;
    fx.fly(p, { x: 900, z: 0 }, () => p.log.moved++, { done: () => done++ });
    check("flight: controls locked", p.log.input[C.Movement] === false && p.log.input[C.Camera] === false);
    check("flight: starts at the player's view", p.log.cams[0]?.opts.location.y === 65.6 && p.log.cams[0]?.opts.rotation.x === 10);
    check("flight: counts as flying", fx.isFlying(p));
    check("flight: not moved yet", p.log.moved === 0);
    // Run until the glide has been set (camera at x 900), checking the move came first.
    while (mc.system.pending.length && !p.log.cams.some((c) => c.opts.location.x === 900)) mc.system.pending.shift().fn();
    movedBeforeGlide = p.log.moved === 1;
    check("flight: moved as the glide starts", movedBeforeGlide);
    check("flight: three pull-out steps before the glide", p.log.cams.length === 1 + 3 + 1);
    mc.flushTimeouts();
    check("flight: moved once only", p.log.moved === 1);
    check("flight: all steps used the free camera", p.log.cams.every((c) => c.preset === "minecraft:free"));
    check("flight: 1 start + 3 up + glide + 3 down", p.log.cams.length === 8);
    check("flight: steps ease (except the start)", p.log.cams.slice(1).every((c) => c.opts.easeOptions?.easeTime > 0));
    check("flight: camera back to normal", p.log.cleared === 1);
    check("flight: controls back", p.log.input[C.Movement] === true && p.log.input[C.Camera] === true);
    check("flight: done once", done === 1 && !fx.isFlying(p));
    check("flight: whoosh per step and a landing sound", p.log.sounds.length === 8 && p.log.sounds.at(-1) === config.teleportArriveSound);
  }

  // A second teleport during a flight doesn't stack another flight on top.
  {
    mc.system.pending.length = 0;
    const p = fakePlayer();
    fx.fly(p, { x: 900, z: 0 }, () => p.log.moved++);
    const camsBefore = p.log.cams.length;
    let second = 0;
    fx.fly(p, { x: 50, z: 0 }, () => second++);
    check("second during flight: ignored (no camera flight, no move)", p.log.cams.length === camsBefore && second === 0);
    mc.flushTimeouts();
  }

  // Round ends before the move: the flight stops and the player is NOT moved.
  {
    mc.system.pending.length = 0;
    const p = fakePlayer();
    let valid = true;
    let done = 0;
    fx.fly(p, { x: 900, z: 0 }, () => p.log.moved++, { stillValid: () => valid, done: () => done++ });
    mc.system.pending.shift().fn(); // first step up
    valid = false;
    mc.flushTimeouts();
    check("round ended: not moved", p.log.moved === 0);
    check("round ended: camera and controls back", p.log.cleared === 1 && p.log.input[C.Movement] === true && p.log.input[C.Camera] === true);
    check("round ended: done not called", done === 0 && !fx.isFlying(p));
  }

  // The camera throws mid-flight: they still get moved and get their view back.
  {
    mc.system.pending.length = 0;
    const p = fakePlayer();
    let n = 0;
    const real = p.camera.setCamera;
    p.camera.setCamera = (a, b) => {
      if (++n === 3) throw new Error("camera failed");
      real(a, b);
    };
    fx.fly(p, { x: 900, z: 0 }, () => p.log.moved++);
    mc.flushTimeouts();
    check("camera error: still moved", p.log.moved === 1);
    check("camera error: view and controls back", p.log.cleared === 1 && p.log.input[C.Movement] === true);
  }

  // restore() (used on rejoin) always gives the camera and controls back.
  {
    const p = fakePlayer();
    fx.restore(p);
    check("restore clears the camera and unlocks", p.log.cleared === 1 && p.log.input[C.Movement] === true && p.log.input[C.Camera] === true);
  }

  mc.system.pending.length = 0;
  return { passed: fails.length === 0, fails: [...new Set(fails)].slice(0, 10) };
}
