import express from "express";
import { verifyTelegramInitData, TelegramAuthError } from "./telegramAuth.mjs";
import { getFirebaseAdmin, getCredentialMode } from "./firebaseAdmin.mjs";
import {
  issueSessionToken,
  verifySessionToken,
  isSessionSecretConfigured,
  SessionAuthError,
} from "./sessionService.mjs";
import { createRateLimiter } from "./rateLimiter.mjs";
import {
  ensureVerifiedTelegramUser,
  createPendingRewardSession,
  processRewardAttempt,
  getUserAccountAndHistory,
  getUserPlaybackStatus,
  getUserRewardHistory,
  buildPlaybackStatus,
  verifyPostbackSecret,
  resolveAuthenticatedYmidOwner,
  RewardServiceError,
} from "./rewardService.mjs";

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

function getConfiguredMonetagZoneId() {
  const raw = process.env.MONETAG_ZONE_ID?.trim() || "";
  return /^[0-9]{4,16}$/.test(raw) ? raw : "";
}

function handleRouteError(res, err) {
  if (
    err instanceof TelegramAuthError ||
    err instanceof RewardServiceError ||
    err instanceof SessionAuthError
  ) {
    return res.status(err.statusCode).json({ ok: false, error: err.message });
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  if (
    message.includes("PERMISSION_DENIED") ||
    message.includes("Could not load the default credentials") ||
    message.includes("Unable to detect a Project Id") ||
    message.includes("FIREBASE_SERVICE_ACCOUNT_JSON")
  ) {
    return res.status(503).json({
      ok: false,
      error: "Firebase Admin credentials or IAM permissions are not configured for this project.",
    });
  }
  console.error("TMA API error:", message);
  return res.status(500).json({ ok: false, error: "Server error processing request." });
}

export function createTmaApiRouter({ getAdmin = getFirebaseAdmin, nowFn = () => Date.now() } = {}) {
  const router = express.Router();
  const getDb = () => getAdmin().db;

  // Security headers for authenticated API responses (no wildcard CORS)
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  router.use(express.json({ limit: "32kb" }));

  const generalLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    message: "Too many API requests. Please wait a minute.",
    nowFn,
  });
  const authLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    message: "Too many authentication attempts. Please wait a minute.",
    nowFn,
  });
  const rewardLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyFn: (req) => `${req.ip || "ip"}:${req.tmaSession?.telegramId || "anon"}`,
    message: "Too many reward requests. Please slow down.",
    nowFn,
  });

  router.use(generalLimiter);

  function requireBearerSession(req, res, next) {
    try {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({ ok: false, error: "Missing Authorization Bearer session token." });
      }
      const session = verifySessionToken(token, { nowMs: nowFn() });
      req.tmaSession = session;
      next();
    } catch (err) {
      handleRouteError(res, err);
    }
  }

  function isMonetagConfigured() {
    return Boolean(getConfiguredMonetagZoneId() && process.env.MONETAG_POSTBACK_SECRET?.trim());
  }

  router.get("/health", (_req, res) => {
    const { projectId, firestoreDatabaseId } = getAdmin();
    const monetagZoneId = getConfiguredMonetagZoneId();
    res.json({
      ok: true,
      projectId,
      database: firestoreDatabaseId,
      runtime: process.env.NETLIFY ? "netlify_functions" : "node_express",
      firebaseCredentialMode: getCredentialMode(),
      authMode: "server_bearer_session",
      rateLimiting: "per_instance_memory",
      sessionRevocation: "stateless_15m_expiry",
      telegramBotConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
      sessionSecretConfigured: isSessionSecretConfigured(),
      monetagConfigured: isMonetagConfigured(),
      monetagZoneId: monetagZoneId || null,
    });
  });

  /**
   * POST /api/tma/auth
   * Verifies raw Telegram Mini App initData via HMAC-SHA256 on the server,
   * initializes/refreshes `telegramUsers/{telegramId}` in Firestore,
   * and returns a short-lived (15m) HMAC-signed Bearer session token.
   */
  router.post("/auth", authLimiter, async (req, res) => {
    try {
      const rawInitData = req.body && typeof req.body.initData === "string" ? req.body.initData : "";
      const botToken = process.env.TELEGRAM_BOT_TOKEN || "";

      const nowMs = nowFn();
      const verifiedUser = verifyTelegramInitData(rawInitData, botToken, {
        nowSeconds: Math.floor(nowMs / 1000),
      });
      const db = getDb();

      const userRecord = await ensureVerifiedTelegramUser(db, verifiedUser, { nowMs });
      const rewardHistory = await getUserRewardHistory(db, verifiedUser.telegramId);
      const playbackStatus = buildPlaybackStatus(userRecord, nowMs);
      const session = issueSessionToken(userRecord, { nowMs });
      const monetagZoneId = getConfiguredMonetagZoneId();

      res.json({
        ok: true,
        sessionToken: session.token,
        expiresAt: session.expiresAt,
        userRecord,
        playbackStatus,
        rewardHistory,
        monetagZoneId: monetagZoneId || null,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  /**
   * POST /api/tma/logout
   * MVP stateless logout: frontend clears its in-memory Bearer token.
   * Already issued tokens remain valid until their 15-minute expiry.
   */
  router.post("/logout", requireBearerSession, (_req, res) => {
    res.json({ ok: true });
  });

  /**
   * GET /api/tma/profile (and alias /api/tma/me)
   * Returns authenticated user's persistent Firestore profile, playback status, and reward history.
   */
  async function handleProfileRequest(req, res) {
    try {
      const db = getDb();
      const result = await getUserAccountAndHistory(db, req.tmaSession.telegramId, {
        nowMs: nowFn(),
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      handleRouteError(res, err);
    }
  }
  router.get("/profile", requireBearerSession, handleProfileRequest);
  router.get("/me", requireBearerSession, handleProfileRequest);

  /**
   * GET /api/tma/reward-history
   * Returns authenticated user's server-managed reward history.
   */
  router.get("/reward-history", requireBearerSession, async (req, res) => {
    try {
      const db = getDb();
      const limitParam = req.query && typeof req.query.limit === "string" ? req.query.limit : "25";
      const rewardHistory = await getUserRewardHistory(db, req.tmaSession.telegramId, {
        historyLimit: limitParam,
      });
      res.json({
        ok: true,
        telegramId: req.tmaSession.telegramId,
        rewardHistory,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  /**
   * GET /api/tma/playback-status
   * Returns authoritative server playback deadline, unlocked ms, and rewarded ad count.
   */
  router.get("/playback-status", requireBearerSession, async (req, res) => {
    try {
      const db = getDb();
      const playbackStatus = await getUserPlaybackStatus(db, req.tmaSession.telegramId, {
        nowMs: nowFn(),
      });
      res.json({ ok: true, playbackStatus });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  /**
   * POST /api/tma/ad-session
   * Associates a unique single-use `ymid` with the authenticated Telegram user (`req.tmaSession.telegramId`)
   * when Monetag is configured. Never relies on client-supplied `telegramId`.
   */
  router.post("/ad-session", requireBearerSession, rewardLimiter, async (req, res) => {
    try {
      if (!isMonetagConfigured()) {
        return res.status(503).json({ ok: false, error: "Rewarded ads are not available yet." });
      }
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const provider = typeof body.provider === "string" ? body.provider : "monetag";
      const ymid = typeof body.ymid === "string" ? body.ymid : "";
      const requestVar =
        typeof body.requestVar === "string" && body.requestVar.trim()
          ? body.requestVar.trim()
          : "playback_unlock";
      const db = getDb();
      const session = await createPendingRewardSession(db, {
        telegramId: req.tmaSession.telegramId,
        ymid,
        provider,
        adType: "rewarded_interstitial",
        requestVar,
        nowMs: nowFn(),
      });
      res.status(201).json({ ok: true, session });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  /**
   * POST /api/tma/reward
   * Records uncredited client-side ad exits (closed/incomplete/failed/skipped).
   * Client-submitted "completed" claims are ALWAYS rejected (403); rewards are
   * credited exclusively via Monetag S2S postback (`GET /api/tma/monetag/postback`).
   */
  router.post("/reward", requireBearerSession, rewardLimiter, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
      const status = typeof body.status === "string" ? body.status.trim() : "";
      const provider = typeof body.provider === "string" ? body.provider.trim() : "monetag";

      const db = getDb();
      const result = await processRewardAttempt(db, {
        telegramId: req.tmaSession.telegramId,
        eventId,
        status,
        provider,
        verifiedByServer: false,
        nowMs: nowFn(),
      });

      res.status(result.credited || result.duplicate ? 200 : 400).json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  /**
   * GET /api/tma/monetag/postback
   * Official Monetag Telegram Mini App S2S Postback endpoint.
   * Expected Monetag SSP Postback URL:
   * https://<backend-or-proxy>/api/tma/monetag/postback?secret=<MONETAG_POSTBACK_SECRET>&ymid={ymid}&zone_id={zone_id}&event_type={event_type}&reward_event_type={reward_event_type}&telegram_id={telegram_id}
   *
   * Security guarantees:
   * - Returns 503 if Monetag is not configured yet
   * - Validates secret against server-only MONETAG_POSTBACK_SECRET (403 on mismatch)
   * - Requires zone_id matching MONETAG_ZONE_ID (400 if missing/mismatched)
   * - Resolves authenticated user exclusively from server-bound ymid session (never client telegram_id alone)
   * - Processes rewarded interstitial `event_type=impression` + `reward_event_type=valued` ONLY
   * - Ignores click/banner/non-impression events without crediting and without blocking valid impressions
   * - Grants +10 minutes and +1 rewardedAdCount atomically once per unique ymid
   */
  router.get("/monetag/postback", rewardLimiter, async (req, res) => {
    try {
      const configuredZoneId = getConfiguredMonetagZoneId();
      const expectedSecret = process.env.MONETAG_POSTBACK_SECRET || "";
      if (!configuredZoneId || !expectedSecret.trim()) {
        return res.status(503).json({ ok: false, error: "Rewarded ads are not available yet." });
      }

      const secret = typeof req.query.secret === "string" ? req.query.secret : "";
      if (!verifyPostbackSecret(secret, expectedSecret)) {
        return res.status(403).json({ ok: false, error: "Invalid Monetag postback secret." });
      }

      const zoneIdParam =
        typeof req.query.zone_id === "string" ? req.query.zone_id.trim() : "";
      if (!zoneIdParam || zoneIdParam !== configuredZoneId) {
        return res.status(400).json({ ok: false, error: "Invalid or missing Monetag zone_id." });
      }

      const ymid = typeof req.query.ymid === "string" ? req.query.ymid.trim() : "";
      const telegramIdParam =
        typeof req.query.telegram_id === "string" ? req.query.telegram_id.trim() : "";

      const db = getDb();
      const associatedTelegramId = await resolveAuthenticatedYmidOwner(db, ymid);
      if (!associatedTelegramId) {
        return res.status(404).json({ ok: false, error: "Reward session not found for ymid." });
      }
      if (telegramIdParam && telegramIdParam !== associatedTelegramId) {
        return res.status(400).json({ ok: false, error: "Mismatched telegram_id for ymid." });
      }

      const eventType =
        typeof req.query.event_type === "string"
          ? req.query.event_type.trim().toLowerCase()
          : "";
      const adTypeParam =
        typeof req.query.ad_type === "string"
          ? req.query.ad_type.trim().toLowerCase()
          : typeof req.query.ad_format === "string"
            ? req.query.ad_format.trim().toLowerCase()
            : "";

      if (adTypeParam === "banner") {
        return res.status(200).json({
          ok: true,
          credited: false,
          ignored: true,
          reason: "banner_not_rewarded",
        });
      }

      if (eventType !== "impression") {
        return res.status(200).json({
          ok: true,
          credited: false,
          ignored: true,
          reason: eventType === "click" ? "click_not_rewarded" : "non_impression_event",
        });
      }

      const rewardEventType =
        typeof req.query.reward_event_type === "string"
          ? req.query.reward_event_type.trim().toLowerCase()
          : "";

      if (rewardEventType !== "valued") {
        // Record non-valued / incomplete Monetag impression without crediting, return 200 to prevent unnecessary retries
        try {
          await processRewardAttempt(db, {
            telegramId: associatedTelegramId,
            eventId: ymid,
            status: "incomplete",
            provider: "monetag",
            verifiedByServer: false,
            requireExistingSession: true,
            nowMs: nowFn(),
          });
        } catch (err) {
          if (err instanceof RewardServiceError && (err.statusCode === 404 || err.statusCode === 409)) {
            return res.status(200).json({ ok: true, credited: false, ignored: true });
          }
          throw err;
        }
        return res.status(200).json({ ok: true, credited: false, reason: "non_valued" });
      }

      const result = await processRewardAttempt(db, {
        telegramId: associatedTelegramId,
        eventId: ymid,
        status: "completed",
        provider: "monetag",
        verifiedByServer: true,
        requireExistingSession: true,
        nowMs: nowFn(),
      });

      return res.status(200).json({
        ok: true,
        credited: result.credited,
        duplicate: result.duplicate,
      });
    } catch (err) {
      if (err instanceof RewardServiceError && err.statusCode === 409) {
        return res.status(200).json({ ok: true, credited: false, alreadyFinalized: true });
      }
      handleRouteError(res, err);
    }
  });

  router.use((_req, res) => {
    res.status(404).json({ ok: false, error: "API endpoint not found." });
  });

  return router;
}
