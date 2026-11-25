/**
 * Rewarded Playback & Unlock Countdown Manager
 * Ported from NovaPlayer Android AdManager.kt (ad-SDK-free TMA version).
 *
 * - Default initial unlocked time: 10 minutes (600,000 ms)
 * - Countdown ticks only during active video playback
 * - Persisted via localStorage matching Android SharedPreferences keys
 * - Advertising SDK is intentionally NOT integrated in v1
 */

export const REWARD_UNLOCK_DURATION_MS = 10 * 60 * 1000; // 600,000 ms

const STORAGE_KEY_AD_COUNT = "nova_player_video_ad_count";
const STORAGE_KEY_UNLOCKED_MS = "nova_player_unlocked_playback_ms";

const listeners = new Set();

let adCount = 0;
let unlockedPlaybackMs = REWARD_UNLOCK_DURATION_MS;
let initialized = false;

function safeReadInt(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function safeWriteInt(key, value) {
  try {
    window.localStorage.setItem(key, String(Math.max(0, Math.floor(value))));
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

function notify() {
  const snapshot = getState();
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function init() {
  if (initialized) return getState();
  adCount = safeReadInt(STORAGE_KEY_AD_COUNT, 0);
  unlockedPlaybackMs = safeReadInt(STORAGE_KEY_UNLOCKED_MS, REWARD_UNLOCK_DURATION_MS);

  // Ensure initial persisted values exist on first launch
  safeWriteInt(STORAGE_KEY_AD_COUNT, adCount);
  safeWriteInt(STORAGE_KEY_UNLOCKED_MS, unlockedPlaybackMs);

  initialized = true;
  notify();
  return getState();
}

export function getState() {
  return {
    adCount,
    unlockedPlaybackMs,
    formattedTime: formatRemainingTime(unlockedPlaybackMs),
    isExpired: unlockedPlaybackMs <= 0,
  };
}

export function getAdCount() {
  return adCount;
}

export function getUnlockedPlaybackMs() {
  return unlockedPlaybackMs;
}

export function consumePlaybackTime(elapsedMs) {
  if (elapsedMs <= 0 || unlockedPlaybackMs <= 0) {
    return unlockedPlaybackMs <= 0;
  }
  const updated = Math.max(0, unlockedPlaybackMs - elapsedMs);
  unlockedPlaybackMs = updated;
  safeWriteInt(STORAGE_KEY_UNLOCKED_MS, updated);
  notify();
  return updated <= 0;
}

export function addUnlockedPlaybackTime(durationMs = REWARD_UNLOCK_DURATION_MS) {
  if (durationMs <= 0) return;
  unlockedPlaybackMs = Math.max(0, unlockedPlaybackMs) + durationMs;
  safeWriteInt(STORAGE_KEY_UNLOCKED_MS, unlockedPlaybackMs);
  notify();
}

/**
 * Future ad-provider completion hook.
 * Call ONLY when an actual ad provider confirms reward completion.
 */
export function grantRewardedUnlock(durationMs = REWARD_UNLOCK_DURATION_MS) {
  adCount += 1;
  safeWriteInt(STORAGE_KEY_AD_COUNT, adCount);
  addUnlockedPlaybackTime(durationMs);
}

export function isProviderConfigured() {
  // No advertising SDK is integrated in v1
  return false;
}

export function formatRemainingTime(remainingMs) {
  const safeMs = Math.max(0, remainingMs);
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function subscribe(listener) {
  listeners.add(listener);
  listener(getState());
  return () => listeners.delete(listener);
}
