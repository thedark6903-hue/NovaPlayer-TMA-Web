import crypto from "node:crypto";

const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_CLOCK_SKEW_SECONDS = 60;
const MIN_SESSION_SECRET_LENGTH = 16;

export class SessionAuthError extends Error {
  constructor(message, statusCode = 401) {
    super(message);
    this.name = "SessionAuthError";
    this.statusCode = statusCode;
  }
}

export function isSessionSecretConfigured() {
  const configured = process.env.SESSION_SECRET?.trim();
  return Boolean(configured && configured.length >= MIN_SESSION_SECRET_LENGTH);
}

export function getSessionSecret() {
  const configured = process.env.SESSION_SECRET?.trim();
  if (!configured || configured.length < MIN_SESSION_SECRET_LENGTH) {
    throw new SessionAuthError(
      `Server SESSION_SECRET environment variable is required (minimum ${MIN_SESSION_SECRET_LENGTH} characters).`,
      500
    );
  }
  return configured;
}

export function assertSessionSecretConfigured() {
  getSessionSecret();
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64url");
}

function base64UrlDecodeToJson(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new SessionAuthError("Malformed session token.", 401);
  }
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    return JSON.parse(raw);
  } catch {
    throw new SessionAuthError("Invalid session token payload.", 401);
  }
}

/**
 * Issues a short-lived (15-minute) HMAC-SHA256 signed Bearer session token.
 * Requires configured SESSION_SECRET (no in-memory fallback).
 * Stored in frontend JS memory only; never persisted in localStorage.
 * Note: For the simplified MVP, tokens are stateless and remain valid until their 15-minute expiry.
 */
export function issueSessionToken(
  user,
  { secret = getSessionSecret(), nowMs = Date.now(), ttlMs = DEFAULT_SESSION_TTL_MS } = {}
) {
  if (!user || typeof user.telegramId !== "string" || !/^[0-9]{1,20}$/.test(user.telegramId)) {
    throw new SessionAuthError("Cannot issue session for invalid Telegram user.", 400);
  }
  if (typeof secret !== "string" || secret.trim().length < MIN_SESSION_SECRET_LENGTH) {
    throw new SessionAuthError("Server SESSION_SECRET is invalid or too short.", 500);
  }

  const issuedAtSec = Math.floor(nowMs / 1000);
  const ttlSec = Math.max(60, Math.floor(ttlMs / 1000));
  const expSec = issuedAtSec + ttlSec;
  const jti = crypto.randomUUID();

  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    sub: user.telegramId,
    username: typeof user.telegramUsername === "string" ? user.telegramUsername.slice(0, 64) : "",
    jti,
    iat: issuedAtSec,
    exp: expSec,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createHmac("sha256", secret.trim())
    .update(signingInput)
    .digest("base64url");

  return {
    token: `${signingInput}.${signature}`,
    jti,
    expiresAt: expSec * 1000,
    issuedAt: issuedAtSec * 1000,
    ttlMs: ttlSec * 1000,
  };
}

/**
 * Verifies an incoming Bearer session token's signature, expiry, and claims.
 */
export function verifySessionToken(
  token,
  { secret = getSessionSecret(), nowMs = Date.now() } = {}
) {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    throw new SessionAuthError("Missing or oversized Bearer session token.", 401);
  }
  if (typeof secret !== "string" || secret.trim().length < MIN_SESSION_SECRET_LENGTH) {
    throw new SessionAuthError("Server SESSION_SECRET is not configured.", 500);
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new SessionAuthError("Malformed Bearer session token.", 401);
  }

  const [encodedHeader, encodedPayload, encodedSig] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSig || !/^[A-Za-z0-9_-]+$/.test(encodedSig)) {
    throw new SessionAuthError("Invalid session token encoding.", 401);
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSigBuf = crypto.createHmac("sha256", secret.trim()).update(signingInput).digest();

  let providedSigBuf;
  try {
    providedSigBuf = Buffer.from(encodedSig, "base64url");
  } catch {
    throw new SessionAuthError("Invalid session token signature.", 401);
  }

  if (
    expectedSigBuf.length !== providedSigBuf.length ||
    !crypto.timingSafeEqual(expectedSigBuf, providedSigBuf)
  ) {
    throw new SessionAuthError("Session signature verification failed.", 401);
  }

  const header = base64UrlDecodeToJson(encodedHeader);
  if (!header || header.alg !== "HS256" || header.typ !== "JWT") {
    throw new SessionAuthError("Unsupported session token algorithm.", 401);
  }

  const payload = base64UrlDecodeToJson(encodedPayload);
  if (
    !payload ||
    typeof payload.sub !== "string" ||
    !/^[0-9]{1,20}$/.test(payload.sub) ||
    typeof payload.jti !== "string" ||
    payload.jti.length < 8 ||
    payload.jti.length > 128 ||
    typeof payload.iat !== "number" ||
    typeof payload.exp !== "number"
  ) {
    throw new SessionAuthError("Invalid session token claims.", 401);
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (payload.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    throw new SessionAuthError("Session token issue time is invalid.", 401);
  }
  if (nowSec >= payload.exp) {
    throw new SessionAuthError("Session has expired. Please re-authenticate.", 401);
  }

  return {
    telegramId: payload.sub,
    telegramUsername: typeof payload.username === "string" ? payload.username : "",
    jti: payload.jti,
    issuedAt: payload.iat * 1000,
    expiresAt: payload.exp * 1000,
  };
}
