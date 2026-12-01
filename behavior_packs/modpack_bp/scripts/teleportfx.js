// Teleport camera flight: when a seeker teleports, their camera pulls up above them in three steps, glides
// across to the destination high in the sky, then drops back down in three steps to their new spot. The real
// move happens as the glide starts, so the destination has time to load while the camera travels.
//
// Our own take on the "camera zooms out over the map" teleport idea (stable camera API, vanilla sounds).

import * as mc from "@minecraft/server";
import { system } from "@minecraft/server";
import { CONFIG } from "./config.js";

const TICKS = 20;

/** Heights above the player for the three pull-out steps (the drop-in uses them in reverse). */
export const STAGE_HEIGHTS = [12, 45, 120];
/** Seconds each pull-out / drop-in step takes. */
export const STAGE_SECONDS = 0.7;
/** Seconds the glide across takes: grows with distance, within these limits. */
export const GLIDE_MIN_SECONDS = 1.2;
export const GLIDE_MAX_SECONDS = 2.5;
export const GLIDE_BLOCKS_PER_SECOND = 400;

/** Players whose camera is in flight (id → true), so a second teleport can't start on top of it. */
const flying = new Map();

/** How long the glide across takes for a trip of this many blocks. */
export function glideSeconds(distance) {
  const s = (Number.isFinite(distance) ? Math.max(0, distance) : 0) / GLIDE_BLOCKS_PER_SECOND;
  return Math.min(GLIDE_MAX_SECONDS, Math.max(GLIDE_MIN_SECONDS, s));
}

/**
 * The camera's path for a flight from the eye position `from` to a spot above x/z `to`, as steps of
 * { location, rotation, seconds, ease, sound }. `yaw` is the player's facing, kept throughout so the view
 * doesn't spin. Pull-out steps look straight down. The drop-in steps are relative to wherever the player
 * actually ends up, so they're built later (see dropSteps).
 */
export function pullSteps(from, yaw) {
  return STAGE_HEIGHTS.map((h, i) => ({
    location: { x: from.x, y: from.y + h, z: from.z },
    rotation: { x: 90, y: yaw },
    seconds: STAGE_SECONDS,
    ease: i === 0 ? "InOutSine" : "OutSine",
    pitch: 1.3 - i * 0.15,
  }));
}

export function glideStep(from, to, yaw) {
  const top = from.y + STAGE_HEIGHTS[STAGE_HEIGHTS.length - 1];
  return {
    location: { x: to.x, y: top, z: to.z },
    rotation: { x: 90, y: yaw },
    seconds: glideSeconds(Math.hypot(to.x - from.x, to.z - from.z)),
    ease: "InOutSine",
    pitch: 0.8,
  };
}

/** The drop-in steps toward the player's eye position `eye`, ending at their own view (`rotation`). */
export function dropSteps(eye, rotation) {
  const hs = STAGE_HEIGHTS.slice(0, -1).reverse(); // 45, 12
  const steps = hs.map((h, i) => ({
    location: { x: eye.x, y: eye.y + h, z: eye.z },
    rotation: { x: 90, y: rotation.y },
    seconds: STAGE_SECONDS,
    ease: "InSine",
    pitch: 1.0 + i * 0.15,
  }));
  steps.push({ location: { ...eye }, rotation: { x: rotation.x, y: rotation.y }, seconds: STAGE_SECONDS, ease: "InOutSine", pitch: 1.3 });
  return steps;
}

function canFly(player) {
  return CONFIG.teleportAnimation !== false && typeof player?.camera?.setCamera === "function";
}

function setInput(player, enabled) {
  for (const name of ["Camera", "Movement"]) {
    try {
      const category = mc.InputPermissionCategory?.[name];
      if (category !== undefined) player.inputPermissions.setPermissionCategory(category, enabled);
    } catch {}
  }
}

function easeType(name) {
  return mc.EasingType?.[name] ?? name;
}

function moveCamera(player, step) {
  player.camera.setCamera("minecraft:free", {
    location: step.location,
    rotation: step.rotation,
    easeOptions: { easeTime: step.seconds, easeType: easeType(step.ease) },
  });
  try {
    // Played where the camera is heading: with a free camera, sounds at the player's body can be too far away.
    player.playSound(CONFIG.teleportWhooshSound, { location: step.location, pitch: step.pitch, volume: 0.8 });
  } catch {}
}

/** Puts the player's camera and controls back to normal (also used when someone rejoins mid-flight). */
export function restore(player) {
  flying.delete(player?.id);
  try {
    player.camera.clear();
  } catch {}
  setInput(player, true);
}

export function isFlying(player) {
  return flying.has(player?.id);
}

/**
 * Teleports with the camera flight. `to` is the destination's x/z (for the glide); `move()` does the real
 * teleport; `stillValid()` says whether the flight should carry on (returns false if the round ended);
 * `done()` runs once the player has their own view back. Without the camera API (or with the animation
 * turned off), it just moves them straight away.
 */
export function fly(player, to, move, { stillValid = () => true, done = () => {} } = {}) {
  if (flying.has(player?.id)) return false; // already mid-flight (the game refuses this before getting here)
  if (!canFly(player)) {
    move();
    done();
    return;
  }
  let eye, rot;
  try {
    eye = player.getHeadLocation();
    rot = player.getRotation();
  } catch {
    move();
    done();
    return;
  }
  flying.set(player.id, true);
  setInput(player, false);

  // moved: the real teleport already happened. stale: the round ended, so don't move them any more.
  const finish = (moved, stale = false) => {
    if (!moved && !stale) {
      try {
        move();
      } catch {}
    }
    restore(player);
    if (stale) return;
    try {
      player.playSound(CONFIG.teleportArriveSound, { pitch: 1.2 });
    } catch {}
    done();
  };

  // Run steps one after another; stop cleanly if the player leaves or the round ends.
  let moved = false;
  const run = (steps, next) => {
    const go = (i) => {
      if (!player.isValid) return flying.delete(player.id);
      if (!stillValid()) return finish(moved, true);
      if (i >= steps.length) return next();
      try {
        moveCamera(player, steps[i]);
      } catch {
        return finish(moved);
      }
      system.runTimeout(() => go(i + 1), Math.ceil(steps[i].seconds * TICKS));
    };
    go(0);
  };

  try {
    // Start exactly at the player's own view, so the first step eases smoothly out of first person.
    player.camera.setCamera("minecraft:free", { location: eye, rotation: { x: rot.x, y: rot.y } });
  } catch {
    flying.delete(player.id);
    setInput(player, true);
    move();
    done();
    return;
  }

  system.runTimeout(() => {
    run(pullSteps(eye, rot.y), () => {
      // Move now: the destination loads while the camera glides over.
      try {
        move();
      } catch {}
      moved = true;
      run([glideStep(eye, to, rot.y)], () => {
        let landing, view;
        try {
          landing = player.getHeadLocation();
          view = player.getRotation();
        } catch {
          return finish(true);
        }
        // Keep the yaw from the flight so the last step doesn't spin round.
        run(dropSteps(landing, { x: view.x, y: rot.y }), () => finish(true));
      });
    });
  }, 1);
}
