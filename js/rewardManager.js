/**
 * Rewarded Playback & Unlock Countdown Manager
 *
 * - Authoritative user record (`rewardedAdCount`, `unlockedPlaybackMs`, `rewardDeadlineMs`,
 *   `accountStatus`) and `rewardHistory` are synced from the trusted backend (`/api/tma/*`).
 * - `localStorage` is used ONLY for temporary UI state when running unauthenticated outside Telegram
 *   and is never used as an authoritative reward store or for storing session tokens.
 */

export const REWARD_UNLOCK_DURATION_MS = 10 * 60 * 1000; // 600,000 ms (10 minutes)

const TEMP_UI_KEY_COUNT = "nova_player_temp_ui_count";
const TEMP_UI_KEY_PLAYBACK_MS = "nova_player_temp_ui_playback_ms";

const listeners = new Set();

let adCount = 0;
let unlockedPlaybackMs = REWARD_UNLOCK_DURATION_MS;
let rewardDeadlineMs = null;
let accountStatus = "active";
let rewardHistory = [];
let authoritativeSynced = false;
let currentTelegramId = null;
let providerZoneId = "";
let initialized = false;

function readTempUiInt(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeTempUiInt(key, value) {
  try {
    window.localStorage.setItem(key, String(Math.max(0, Math.floor(value))));
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

function computeEffectiveRemainingMs() {
  if (authoritativeSynced && typeof rewardDeadlineMs === "number" && Number.isFinite(rewardDeadlineMs)) {
    return Math.max(0, rewardDeadlineMs - Date.now());
  }
  let effective = Math.max(0, unlockedPlaybackMs);
  if (typeof rewardDeadlineMs === "number" && Number.isFinite(rewardDeadlineMs) && rewardDeadlineMs > 0) {
    effective = Math.min(effective, Math.max(0, rewardDeadlineMs - Date.now()));
  }
  return effective;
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
  adCount = readTempUiInt(TEMP_UI_KEY_COUNT, 0);
  unlockedPlaybackMs = readTempUiInt(TEMP_UI_KEY_PLAYBACK_MS, REWARD_UNLOCK_DURATION_MS);

  initialized = true;
  notify();
  return getState();
}

export function getState() {
  const effectiveMs = computeEffectiveRemainingMs();
  return {
    telegramId: currentTelegramId,
    adCount,
    unlockedPlaybackMs: effectiveMs,
    rewardDeadlineMs,
    accountStatus,
    rewardHistory: rewardHistory.slice(),
    authoritativeSynced,
    source: authoritativeSynced ? "server" : "temporary_ui_state",
    formattedTime: formatRemainingTime(effectiveMs),
    isExpired: effectiveMs <= 0,
  };
}

export function getAdCount() {
  return adCount;
}

export function getUnlockedPlaybackMs() {
  return computeEffectiveRemainingMs();
}

export function getRewardDeadlineMs() {
  return rewardDeadlineMs;
}

export function getRewardHistory() {
  return rewardHistory.slice();
}

export function setProviderZoneId(zoneId) {
  providerZoneId =
    typeof zoneId === "string" && /^[0-9]{4,16}$/.test(zoneId.trim()) ? zoneId.trim() : "";
}

export function getProviderZoneId() {
  return providerZoneId;
}

export function isProviderConfigured() {
  return Boolean(providerZoneId);
}

/**
 * Syncs authoritative reward fields from the backend `/api/tma/auth` or `/api/tma/profile` user record.
 */
export function syncFromServerRecord(record) {
  if (!record) {
    authoritativeSynced = false;
    currentTelegramId = null;
    rewardDeadlineMs = null;
    accountStatus = "active";
    notify();
    return;
  }

  authoritativeSynced = true;
  currentTelegramId = record.telegramId || null;
  accountStatus = record.accountStatus || "active";

  const serverCount =
    typeof record.rewardedAdCount === "number" ? record.rewardedAdCount : record.count;
  if (typeof serverCount === "number" && Number.isFinite(serverCount) && serverCount >= 0) {
    adCount = serverCount;
  }

  if (
    typeof record.unlockedPlaybackMs === "number" &&
    Number.isFinite(record.unlockedPlaybackMs) &&
    record.unlockedPlaybackMs >= 0
  ) {
    unlockedPlaybackMs = record.unlockedPlaybackMs;
  }

  if (typeof record.rewardDeadlineMs === "number" && Number.isFinite(record.rewardDeadlineMs)) {
    rewardDeadlineMs = record.rewardDeadlineMs;
  } else {
    rewardDeadlineMs = null;
  }

  notify();
}

/**
 * Syncs authoritative playback status from `/api/tma/playback-status`.
 */
export function syncFromPlaybackStatus(playbackStatus) {
  if (!playbackStatus) return;
  syncFromServerRecord(playbackStatus);
}

/**
 * Syncs read-only reward history entries from `/api/tma/reward-history`.
 */
export function syncRewardHistory(events) {
  rewardHistory = Array.isArray(events) ? events : [];
  notify();
}

/**
 * Updates UI countdown while video is actively playing.
 * When synced to backend, server `rewardDeadlineMs` governs expiration across refreshes.
 */
export function consumePlaybackTime(elapsedMs) {
  const effectiveBefore = computeEffectiveRemainingMs();
  if (effectiveBefore <= 0) {
    if (!authoritativeSynced) {
      unlockedPlaybackMs = 0;
      writeTempUiInt(TEMP_UI_KEY_PLAYBACK_MS, 0);
    }
    notify();
    return true;
  }
  if (elapsedMs <= 0) {
    return false;
  }

  if (!authoritativeSynced) {
    const updated = Math.max(0, unlockedPlaybackMs - elapsedMs);
    unlockedPlaybackMs = updated;
    writeTempUiInt(TEMP_UI_KEY_PLAYBACK_MS, updated);
  }
  notify();
  return computeEffectiveRemainingMs() <= 0;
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
