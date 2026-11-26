import crypto from "node:crypto";

const DEFAULT_MAX_AGE_SECONDS = 3600; // 1 hour window for initData freshness
const MAX_FUTURE_SKEW_SECONDS = 300; // 5 minutes

export class TelegramAuthError extends Error {
  constructor(message, statusCode = 401) {
    super(message);
    this.name = "TelegramAuthError";
    this.statusCode = statusCode;
  }
}

/**
 * Verifies raw Telegram Mini App `initData` using HMAC-SHA256 per Telegram's spec:
 * secret_key = HMAC_SHA256("WebAppData", bot_token)
 * expected_hash = hex(HMAC_SHA256(secret_key, sorted_data_check_string))
 */
export function verifyTelegramInitData(
  rawInitData,
  botToken,
  { nowSeconds = Math.floor(Date.now() / 1000), maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS } = {}
) {
  if (typeof botToken !== "string" || botToken.trim().length === 0) {
    throw new TelegramAuthError("Server TELEGRAM_BOT_TOKEN is not configured.", 500);
  }
  if (typeof rawInitData !== "string" || rawInitData.trim().length === 0) {
    throw new TelegramAuthError("Missing Telegram initData.", 401);
  }
  if (rawInitData.length > 8192) {
    throw new TelegramAuthError("Telegram initData exceeds maximum length.", 400);
  }

  const params = new URLSearchParams(rawInitData);
  const hash = params.get("hash");
  if (!hash || !/^[a-fA-F0-9]{64}$/.test(hash)) {
    throw new TelegramAuthError("Invalid Telegram initData hash.", 401);
  }

  const authDateRaw = params.get("auth_date");
  if (!authDateRaw || !/^[0-9]{1,12}$/.test(authDateRaw)) {
    throw new TelegramAuthError("Invalid Telegram auth_date.", 401);
  }
  const authDate = Number.parseInt(authDateRaw, 10);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    throw new TelegramAuthError("Invalid Telegram auth_date.", 401);
  }
  if (nowSeconds - authDate > maxAgeSeconds) {
    throw new TelegramAuthError("Telegram initData has expired.", 401);
  }
  if (authDate - nowSeconds > MAX_FUTURE_SKEW_SECONDS) {
    throw new TelegramAuthError("Telegram auth_date is invalid.", 401);
  }

  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push([key, value]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken.trim()).digest();
  const expectedHashBuf = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const providedHashBuf = Buffer.from(hash.toLowerCase(), "hex");

  if (
    expectedHashBuf.length !== providedHashBuf.length ||
    !crypto.timingSafeEqual(expectedHashBuf, providedHashBuf)
  ) {
    throw new TelegramAuthError("Telegram initData signature verification failed.", 401);
  }

  const userJson = params.get("user");
  if (!userJson) {
    throw new TelegramAuthError("Telegram initData missing user payload.", 400);
  }

  let tgUser;
  try {
    tgUser = JSON.parse(userJson);
  } catch {
    throw new TelegramAuthError("Malformed Telegram user payload.", 400);
  }

  const rawId = tgUser && tgUser.id !== undefined && tgUser.id !== null ? String(tgUser.id) : "";
  if (!/^[0-9]{1,20}$/.test(rawId)) {
    throw new TelegramAuthError("Invalid Telegram user ID.", 400);
  }

  const firstName = typeof tgUser.first_name === "string" ? tgUser.first_name.trim().slice(0, 64) : "";
  const lastName = typeof tgUser.last_name === "string" ? tgUser.last_name.trim().slice(0, 64) : "";
  const telegramUsername =
    typeof tgUser.username === "string" ? tgUser.username.trim().slice(0, 64) : "";
  const combinedName = `${firstName} ${lastName}`.trim();
  const displayName =
    combinedName || (telegramUsername ? `@${telegramUsername}` : `Telegram User ${rawId}`);

  return {
    telegramId: rawId,
    telegramUsername,
    displayName: displayName.slice(0, 128),
    authDate,
  };
}
