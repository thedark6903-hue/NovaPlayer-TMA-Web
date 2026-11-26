import test from "node:test";
import assert from "node:assert/strict";

// Provide minimal browser window/localStorage shim for testing rewardManager.js in Node
const memStorage = new Map();
globalThis.window = {
  localStorage: {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => memStorage.set(k, String(v)),
    removeItem: (k) => memStorage.delete(k),
    clear: () => memStorage.clear(),
  },
};

const rewardManager = await import("../js/rewardManager.js");

test("10-minute playback unlock, countdown, pause preservation, and expiry logic", () => {
  rewardManager.init();

  // Initial state starts at 10:00 (600,000 ms)
  assert.equal(rewardManager.getUnlockedPlaybackMs(), 600_000);
  assert.equal(rewardManager.formatRemainingTime(600_000), "10:00");
  assert.equal(rewardManager.getState().isExpired, false);

  // Consuming 4 minutes (240,000 ms) leaves 06:00 (360,000 ms)
  let expired = rewardManager.consumePlaybackTime(240_000);
  assert.equal(expired, false);
  assert.equal(rewardManager.getUnlockedPlaybackMs(), 360_000);
  assert.equal(rewardManager.formatRemainingTime(360_000), "06:00");

  // Pausing (0 ms consumed) preserves exact remaining time
  expired = rewardManager.consumePlaybackTime(0);
  assert.equal(expired, false);
  assert.equal(rewardManager.getUnlockedPlaybackMs(), 360_000);

  // Consuming remaining 6+ minutes triggers expiry (00:00)
  expired = rewardManager.consumePlaybackTime(400_000);
  assert.equal(expired, true);
  assert.equal(rewardManager.getUnlockedPlaybackMs(), 0);
  assert.equal(rewardManager.getState().isExpired, true);
  assert.equal(rewardManager.formatRemainingTime(0), "00:00");
});

test("Server user record overrides localStorage and enforces server rewardDeadlineMs expiry", () => {
  const realNow = Date.now;
  try {
    let fakeNow = 1_764_000_000_000;
    Date.now = () => fakeNow;

    // Even if localStorage had leftover time, server record overrides it authoritatively
    rewardManager.syncFromServerRecord({
      telegramId: "123456",
      rewardedAdCount: 2,
      unlockedPlaybackMs: 600_000,
      rewardDeadlineMs: fakeNow + 600_000,
      accountStatus: "active",
    });

    let snap = rewardManager.getState();
    assert.equal(snap.source, "server");
    assert.equal(snap.adCount, 2);
    assert.equal(snap.unlockedPlaybackMs, 600_000);
    assert.equal(snap.isExpired, false);

    // Advance wall-clock time by 9m59s -> 1 second left
    fakeNow += 599_000;
    snap = rewardManager.getState();
    assert.equal(snap.unlockedPlaybackMs, 1_000);
    assert.equal(snap.formattedTime, "00:01");
    assert.equal(snap.isExpired, false);

    // Advance past deadline -> expired
    fakeNow += 2_000;
    const expiredOnTick = rewardManager.consumePlaybackTime(250);
    assert.equal(expiredOnTick, true);
    assert.equal(rewardManager.getState().unlockedPlaybackMs, 0);
    assert.equal(rewardManager.getState().isExpired, true);
  } finally {
    Date.now = realNow;
  }
});
