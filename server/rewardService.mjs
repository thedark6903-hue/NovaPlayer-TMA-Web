import crypto from "node:crypto";

export const REWARD_UNLOCK_DURATION_MS = 10 * 60 * 1000; // 600,000 ms (10 minutes)
export const INITIAL_STARTER_PLAYBACK_MS = 10 * 60 * 1000; // 600,000 ms initial starter allowance
export const AD_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

const TELEGRAM_USERS_COLLECTION = "telegramUsers";
const REWARD_HISTORY_SUBCOLLECTION = "rewardHistory";

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{4,128}$/;
const VALID_TELEGRAM_ID_REGEX = /^[0-9]{1,20}$/;
const VALID_PROVIDER_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_AD_STATUSES = new Set(["completed", "incomplete", "failed", "closed", "skipped"]);

export class RewardServiceError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "RewardServiceError";
    this.statusCode = statusCode;
  }
}

export function assertValidTelegramId(telegramId) {
  if (typeof telegramId !== "string" || !VALID_TELEGRAM_ID_REGEX.test(telegramId)) {
    throw new RewardServiceError("Unauthorized or invalid Telegram user ID.", 403);
  }
}

export function assertValidEventId(eventId) {
  if (typeof eventId !== "string" || !VALID_ID_REGEX.test(eventId)) {
    throw new RewardServiceError("Invalid reward event ID.", 400);
  }
}

export function sanitizeProvider(provider, fallback = "monetag") {
  if (typeof provider !== "string") return fallback;
  const trimmed = provider.trim();
  if (!VALID_PROVIDER_REGEX.test(trimmed)) {
    throw new RewardServiceError("Invalid ad provider identifier.", 400);
  }
  return trimmed;
}

/**
 * Parses `telegramId` embedded in a pending session `eventId` formatted as
 * `ad_<telegramId>_<uuid>`. Returns null for legacy/unmatched formats.
 */
export function extractTelegramIdFromEventId(eventId) {
  if (typeof eventId !== "string") return null;
  const match = /^ad_([0-9]{1,20})_[a-zA-Z0-9-]+$/.exec(eventId.trim());
  return match ? match[1] : null;
}

/**
 * Constant-time string secret comparison for Monetag S2S postback `secret` parameter.
 */
export function verifyPostbackSecret(providedSecret, expectedSecret) {
  if (
    typeof providedSecret !== "string" ||
    typeof expectedSecret !== "string" ||
    expectedSecret.trim().length === 0
  ) {
    return false;
  }
  const expectedBuf = crypto.createHash("sha256").update(expectedSecret.trim()).digest();
  const providedBuf = crypto.createHash("sha256").update(providedSecret.trim()).digest();
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function computeRemainingPlaybackMs(userData, nowMs = Date.now()) {
  if (typeof userData?.rewardDeadlineMs === "number" && Number.isFinite(userData.rewardDeadlineMs)) {
    return Math.max(0, userData.rewardDeadlineMs - nowMs);
  }
  const raw = Number(userData?.unlockedPlaybackMs || 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function buildPlaybackStatus(userData, nowMs = Date.now()) {
  const unlockedPlaybackMs = computeRemainingPlaybackMs(userData, nowMs);
  return {
    telegramId: userData.telegramId,
    accountStatus: userData.accountStatus || "active",
    rewardedAdCount: Number(userData.rewardedAdCount || 0),
    unlockedPlaybackMs,
    rewardDeadlineMs:
      typeof userData.rewardDeadlineMs === "number" ? userData.rewardDeadlineMs : null,
    lastRewardGrantedAt:
      typeof userData.lastRewardGrantedAt === "number" ? userData.lastRewardGrantedAt : null,
    isExpired: unlockedPlaybackMs <= 0,
    serverNowMs: nowMs,
  };
}

/**
 * Creates or updates a verified Telegram user record inside `telegramUsers/{telegramId}`
 * without ever overwriting reward counts, deadlines, or creation timestamps.
 */
export async function ensureVerifiedTelegramUser(db, verifiedUser, { nowMs = Date.now() } = {}) {
  assertValidTelegramId(verifiedUser.telegramId);

  const userRef = db.collection(TELEGRAM_USERS_COLLECTION).doc(verifiedUser.telegramId);
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);

    if (!snap.exists) {
      const initialDeadlineMs = nowMs + INITIAL_STARTER_PLAYBACK_MS;
      const newRecord = {
        telegramId: verifiedUser.telegramId,
        telegramUsername: verifiedUser.telegramUsername || "",
        displayName: verifiedUser.displayName,
        authProvider: "telegram",
        accountStatus: "active",
        rewardedAdCount: 0,
        unlockedPlaybackMs: INITIAL_STARTER_PLAYBACK_MS,
        rewardDeadlineMs: initialDeadlineMs,
        lastRewardGrantedAt: null,
        lastAuthDate: typeof verifiedUser.authDate === "number" ? verifiedUser.authDate : null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      tx.set(userRef, newRecord);
      return newRecord;
    }

    const existing = snap.data();
    if (existing.accountStatus && existing.accountStatus !== "active") {
      throw new RewardServiceError("Account is suspended.", 403);
    }

    if (
      typeof verifiedUser.authDate === "number" &&
      typeof existing.lastAuthDate === "number" &&
      verifiedUser.authDate < existing.lastAuthDate
    ) {
      throw new RewardServiceError("Stale Telegram initData replay rejected.", 401);
    }

    const refreshedFields = {
      telegramUsername: verifiedUser.telegramUsername || existing.telegramUsername || "",
      displayName: verifiedUser.displayName || existing.displayName || "Telegram User",
      lastAuthDate:
        typeof verifiedUser.authDate === "number"
          ? verifiedUser.authDate
          : existing.lastAuthDate ?? null,
      updatedAt: nowMs,
    };
    tx.update(userRef, refreshedFields);

    const merged = {
      ...existing,
      ...refreshedFields,
    };
    return {
      ...merged,
      unlockedPlaybackMs: computeRemainingPlaybackMs(merged, nowMs),
    };
  });
}

/**
 * Issues a single-use pending reward session ID (`ad_<telegramId>_<uuid>`)
 * stored at `telegramUsers/{telegramId}/rewardHistory/{eventId}` and passed as `ymid` to Monetag.
 */
export async function createPendingRewardSession(
  db,
  { telegramId, provider = "monetag", nowMs = Date.now() }
) {
  assertValidTelegramId(telegramId);
  const safeProvider = sanitizeProvider(provider);

  const userRef = db.collection(TELEGRAM_USERS_COLLECTION).doc(telegramId);
  const eventId = `ad_${telegramId}_${crypto.randomUUID()}`;
  const eventRef = userRef.collection(REWARD_HISTORY_SUBCOLLECTION).doc(eventId);

  return await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) {
      throw new RewardServiceError("User account not found.", 404);
    }
    const userData = userSnap.data();
    if (userData.accountStatus && userData.accountStatus !== "active") {
      throw new RewardServiceError("Account is not active.", 403);
    }

    const sessionDoc = {
      eventId,
      telegramId,
      adType: "rewarded_video",
      status: "pending",
      credited: false,
      rewardMs: 0,
      previousDeadlineMs: userData.rewardDeadlineMs ?? null,
      newDeadlineMs: userData.rewardDeadlineMs ?? null,
      provider: safeProvider,
      createdAt: nowMs,
      expiresAt: nowMs + AD_SESSION_TTL_MS,
      completedAt: null,
    };

    tx.set(eventRef, sessionDoc);
    return sessionDoc;
  });
}

/**
 * Trusted server-side reward processing with atomic duplicate-reward protection.
 * - Incomplete, failed, closed, or skipped ads are NEVER counted or credited.
 * - Completed ads require verified server/provider proof (`verifiedByServer === true`).
 * - Replaying the same `eventId` is blocked atomically inside the transaction.
 */
export async function processRewardAttempt(
  db,
  {
    telegramId,
    eventId,
    status,
    provider = "monetag",
    verifiedByServer = false,
    requireExistingSession = false,
    nowMs = Date.now(),
  }
) {
  assertValidTelegramId(telegramId);
  assertValidEventId(eventId);
  const safeProvider = sanitizeProvider(provider);

  if (typeof status !== "string" || !ALLOWED_AD_STATUSES.has(status)) {
    throw new RewardServiceError("Invalid ad completion status.", 400);
  }

  const userRef = db.collection(TELEGRAM_USERS_COLLECTION).doc(telegramId);
  const eventRef = userRef.collection(REWARD_HISTORY_SUBCOLLECTION).doc(eventId);

  return await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) {
      throw new RewardServiceError("User account not found.", 404);
    }

    const userData = userSnap.data();
    if (userData.accountStatus && userData.accountStatus !== "active") {
      throw new RewardServiceError("Account is suspended.", 403);
    }

    const eventSnap = await tx.get(eventRef);
    if (requireExistingSession && !eventSnap.exists) {
      throw new RewardServiceError("Reward session not found for eventId.", 404);
    }

    if (eventSnap.exists) {
      const existingEvent = eventSnap.data();
      if (existingEvent.credited === true) {
        return {
          ok: true,
          duplicate: true,
          credited: false,
          user: {
            ...userData,
            unlockedPlaybackMs: computeRemainingPlaybackMs(userData, nowMs),
          },
          event: existingEvent,
          message: "Reward already granted for this event.",
        };
      }
      if (existingEvent.status && existingEvent.status !== "pending") {
        throw new RewardServiceError(
          `Event already finalized with status "${existingEvent.status}".`,
          409
        );
      }
      if (typeof existingEvent.expiresAt === "number" && nowMs > existingEvent.expiresAt) {
        tx.update(eventRef, {
          status: "failed",
          credited: false,
          rewardMs: 0,
          completedAt: nowMs,
        });
        throw new RewardServiceError("Ad session expired before completion.", 410);
      }
    }

    // Incomplete, failed, closed, or skipped ads MUST NOT grant rewards or increment count
    if (status !== "completed") {
      const failedEvent = {
        eventId,
        telegramId,
        adType: "rewarded_video",
        status,
        credited: false,
        rewardMs: 0,
        previousDeadlineMs: userData.rewardDeadlineMs ?? null,
        newDeadlineMs: userData.rewardDeadlineMs ?? null,
        provider: safeProvider,
        createdAt: eventSnap.exists ? eventSnap.data().createdAt : nowMs,
        completedAt: nowMs,
      };
      tx.set(eventRef, failedEvent, { merge: true });
      return {
        ok: false,
        duplicate: false,
        credited: false,
        user: {
          ...userData,
          unlockedPlaybackMs: computeRemainingPlaybackMs(userData, nowMs),
        },
        event: failedEvent,
        message: "Incomplete, failed, or closed ads do not grant rewards.",
      };
    }

    if (!verifiedByServer) {
      throw new RewardServiceError(
        "Unverified client reward claims are rejected. Server/ad-provider verification is required.",
        403
      );
    }

    const previousDeadlineMs =
      typeof userData.rewardDeadlineMs === "number" ? userData.rewardDeadlineMs : null;
    const baseMs = Math.max(nowMs, previousDeadlineMs || 0);
    const newDeadlineMs = baseMs + REWARD_UNLOCK_DURATION_MS;
    const newUnlockedPlaybackMs = Math.max(0, newDeadlineMs - nowMs);
    const newCount = Number(userData.rewardedAdCount || 0) + 1;

    const userUpdate = {
      rewardedAdCount: newCount,
      unlockedPlaybackMs: newUnlockedPlaybackMs,
      rewardDeadlineMs: newDeadlineMs,
      lastRewardGrantedAt: nowMs,
      updatedAt: nowMs,
    };

    const completedEvent = {
      eventId,
      telegramId,
      adType: "rewarded_video",
      status: "completed",
      credited: true,
      rewardMs: REWARD_UNLOCK_DURATION_MS,
      previousDeadlineMs,
      newDeadlineMs,
      provider: safeProvider,
      createdAt: eventSnap.exists ? eventSnap.data().createdAt : nowMs,
      completedAt: nowMs,
    };

    tx.update(userRef, userUpdate);
    tx.set(eventRef, completedEvent, { merge: true });

    return {
      ok: true,
      duplicate: false,
      credited: true,
      user: { ...userData, ...userUpdate },
      event: completedEvent,
      message: "10 minutes playback unlocked.",
    };
  });
}

export async function getUserProfile(db, telegramId, { nowMs = Date.now() } = {}) {
  assertValidTelegramId(telegramId);
  const userRef = db.collection(TELEGRAM_USERS_COLLECTION).doc(telegramId);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    throw new RewardServiceError("User account not found.", 404);
  }
  const userData = userSnap.data();
  return {
    ...userData,
    unlockedPlaybackMs: computeRemainingPlaybackMs(userData, nowMs),
  };
}

export async function getUserPlaybackStatus(db, telegramId, { nowMs = Date.now() } = {}) {
  const user = await getUserProfile(db, telegramId, { nowMs });
  return buildPlaybackStatus(user, nowMs);
}

export async function getUserRewardHistory(db, telegramId, { historyLimit = 25 } = {}) {
  assertValidTelegramId(telegramId);
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(String(historyLimit), 10) || 25));
  const userRef = db.collection(TELEGRAM_USERS_COLLECTION).doc(telegramId);
  const historySnap = await userRef
    .collection(REWARD_HISTORY_SUBCOLLECTION)
    .where("telegramId", "==", telegramId)
    .limit(safeLimit)
    .get();

  return historySnap.docs
    .map((d) => d.data())
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

export async function getUserAccountAndHistory(
  db,
  telegramId,
  { historyLimit = 25, nowMs = Date.now() } = {}
) {
  const user = await getUserProfile(db, telegramId, { nowMs });
  const rewardHistory = await getUserRewardHistory(db, telegramId, { historyLimit });
  const playbackStatus = buildPlaybackStatus(user, nowMs);

  return {
    user,
    rewardHistory,
    playbackStatus,
  };
}
