/**
 * Authenticated Backend API Client for NovaPlayer Telegram Mini App
 *
 * - Exchanges Telegram WebApp initData with `/api/tma/auth` for a short-lived (15m) Bearer session token.
 * - Stores the Bearer session token strictly in JavaScript memory (never localStorage or sessionStorage).
 * - Zero direct client-side Firebase/Firestore SDK access; all user data and reward operations
 *   go exclusively through authenticated `/api/tma/*` backend endpoints.
 */

const REFRESH_INTERVAL_MS = 30_000;
const EXPIRY_REFRESH_BUFFER_MS = 60_000;

let sessionToken = null;
let sessionExpiresAt = 0;
let currentUser = null;
let cachedRawInitData = "";
let monetagZoneId = "";
let refreshTimerId = null;

let callbacks = {
  onAuthChange: null,
  onUserRecord: null,
  onPlaybackStatus: null,
  onRewardHistory: null,
  onConfig: null,
  onError: null,
};

function clearSessionMemory() {
  sessionToken = null;
  sessionExpiresAt = 0;
  currentUser = null;
  callbacks.onAuthChange?.(null);
}

async function requestJson(path, { method = "GET", body, requireAuth = false, retryOnExpired = true } = {}) {
  if (requireAuth) {
    if (
      (!sessionToken || Date.now() >= sessionExpiresAt - EXPIRY_REFRESH_BUFFER_MS) &&
      cachedRawInitData
    ) {
      await authenticateTelegramSession(cachedRawInitData);
    }
    if (!sessionToken) {
      throw new Error("Telegram authentication required.");
    }
  }

  const headers = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (requireAuth && sessionToken) {
    headers.Authorization = `Bearer ${sessionToken}`;
  }

  const response = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "omit",
  });

  if (response.status === 401 && requireAuth && retryOnExpired && cachedRawInitData) {
    clearSessionMemory();
    await authenticateTelegramSession(cachedRawInitData);
    return requestJson(path, { method, body, requireAuth, retryOnExpired: false });
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const errMsg =
      (payload && (payload.error || payload.message)) ||
      `Request failed (${response.status})`;
    throw new Error(errMsg);
  }
  return payload;
}

export function isAuthenticated() {
  return Boolean(sessionToken && Date.now() < sessionExpiresAt && currentUser);
}

export function getCurrentUser() {
  return isAuthenticated() ? currentUser : null;
}

export function getMonetagZoneId() {
  return monetagZoneId;
}

export async function authenticateTelegramSession(rawInitData) {
  if (!rawInitData) {
    clearSessionMemory();
    return { ok: false, reason: "no_telegram_init_data" };
  }

  cachedRawInitData = rawInitData;
  const payload = await requestJson("/api/tma/auth", {
    method: "POST",
    body: { initData: rawInitData },
    requireAuth: false,
    retryOnExpired: false,
  });

  if (!payload || typeof payload.sessionToken !== "string") {
    throw new Error("Invalid authentication response from server.");
  }

  // Keep Bearer session token strictly in JS memory
  sessionToken = payload.sessionToken;
  sessionExpiresAt = Number(payload.expiresAt || Date.now() + 15 * 60 * 1000);
  currentUser = payload.userRecord || null;
  monetagZoneId =
    typeof payload.monetagZoneId === "string" && /^[0-9]{4,16}$/.test(payload.monetagZoneId)
      ? payload.monetagZoneId
      : "";
  callbacks.onConfig?.({ monetagZoneId });

  callbacks.onAuthChange?.(currentUser);
  if (currentUser) {
    callbacks.onUserRecord?.(currentUser);
  }
  if (payload.playbackStatus) {
    callbacks.onPlaybackStatus?.(payload.playbackStatus);
  }
  if (Array.isArray(payload.rewardHistory)) {
    callbacks.onRewardHistory?.(payload.rewardHistory);
  }

  return {
    ok: true,
    user: currentUser,
    playbackStatus: payload.playbackStatus || null,
    rewardHistory: payload.rewardHistory || [],
    monetagZoneId: monetagZoneId || null,
  };
}

export async function fetchProfile() {
  const payload = await requestJson("/api/tma/profile", { requireAuth: true });
  if (payload.user) {
    currentUser = payload.user;
    callbacks.onUserRecord?.(payload.user);
  }
  if (payload.playbackStatus) {
    callbacks.onPlaybackStatus?.(payload.playbackStatus);
  }
  if (Array.isArray(payload.rewardHistory)) {
    callbacks.onRewardHistory?.(payload.rewardHistory);
  }
  return payload;
}

export async function fetchPlaybackStatus() {
  const payload = await requestJson("/api/tma/playback-status", { requireAuth: true });
  if (payload.playbackStatus) {
    callbacks.onPlaybackStatus?.(payload.playbackStatus);
  }
  return payload.playbackStatus;
}

export async function fetchRewardHistory(limit = 25) {
  const payload = await requestJson(`/api/tma/reward-history?limit=${encodeURIComponent(String(limit))}`, {
    requireAuth: true,
  });
  if (Array.isArray(payload.rewardHistory)) {
    callbacks.onRewardHistory?.(payload.rewardHistory);
  }
  return payload.rewardHistory || [];
}

export async function createRewardSession(
  provider = "monetag",
  ymid = "",
  requestVar = "playback_unlock"
) {
  const payload = await requestJson("/api/tma/ad-session", {
    method: "POST",
    body: {
      provider,
      ...(ymid ? { ymid } : {}),
      requestVar,
      adType: "rewarded_interstitial",
    },
    requireAuth: true,
  });
  return payload.session;
}

export async function submitRewardOutcome({ eventId, status, provider = "monetag" }) {
  const payload = await requestJson("/api/tma/reward", {
    method: "POST",
    body: { eventId, status, provider },
    requireAuth: true,
  });
  if (payload && payload.user) {
    currentUser = payload.user;
    callbacks.onUserRecord?.(payload.user);
  }
  return payload;
}

/**
 * Polls `/api/tma/playback-status` after a Monetag ad resolves so the UI updates
 * ONLY when the S2S postback has verified `event_type=impression` and
 * `reward_event_type=valued` on the backend.
 */
export async function pollForVerifiedReward({
  ymid = "",
  previousAdCount,
  previousDeadlineMs,
  attempts = 8,
  delayMs = 1500,
} = {}) {
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      const status = await fetchPlaybackStatus();
      const countIncreased =
        status && Number(status.rewardedAdCount || 0) > Number(previousAdCount || 0);
      const deadlineExtended =
        status &&
        typeof status.rewardDeadlineMs === "number" &&
        status.rewardDeadlineMs > Number(previousDeadlineMs || 0);

      if (countIncreased || deadlineExtended) {
        const history = await fetchRewardHistory().catch(() => []);
        const matchedEvent = ymid
          ? history.find((item) => item && (item.ymid === ymid || item.eventId === ymid))
          : null;
        if (!matchedEvent || matchedEvent.credited === true) {
          return { credited: true, playbackStatus: status };
        }
      }
    } catch {
      // Continue polling briefly while S2S postback arrives
    }
  }
  return { credited: false, playbackStatus: null };
}

export async function logout() {
  const activeToken = sessionToken;
  clearSessionMemory();
  if (refreshTimerId) {
    clearInterval(refreshTimerId);
    refreshTimerId = null;
  }
  if (activeToken) {
    await fetch("/api/tma/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${activeToken}` },
      credentials: "omit",
    }).catch(() => {});
  }
}

export function initSession({
  rawInitData = "",
  onAuthChange,
  onUserRecord,
  onPlaybackStatus,
  onRewardHistory,
  onConfig,
  onError,
} = {}) {
  callbacks = {
    onAuthChange: typeof onAuthChange === "function" ? onAuthChange : null,
    onUserRecord: typeof onUserRecord === "function" ? onUserRecord : null,
    onPlaybackStatus: typeof onPlaybackStatus === "function" ? onPlaybackStatus : null,
    onRewardHistory: typeof onRewardHistory === "function" ? onRewardHistory : null,
    onConfig: typeof onConfig === "function" ? onConfig : null,
    onError: typeof onError === "function" ? onError : null,
  };

  if (refreshTimerId) {
    clearInterval(refreshTimerId);
    refreshTimerId = null;
  }

  if (rawInitData) {
    authenticateTelegramSession(rawInitData).catch((err) => {
      callbacks.onError?.(err);
    });

    refreshTimerId = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!cachedRawInitData) return;
      fetchPlaybackStatus().catch((err) => {
        callbacks.onError?.(err);
      });
    }, REFRESH_INTERVAL_MS);
  } else {
    clearSessionMemory();
    callbacks.onUserRecord?.(null);
    callbacks.onRewardHistory?.([]);
  }
}
