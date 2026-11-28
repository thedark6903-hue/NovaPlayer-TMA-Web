import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import express from "express";

import { verifyTelegramInitData, TelegramAuthError } from "../server/telegramAuth.mjs";
import {
  issueSessionToken,
  verifySessionToken,
  getSessionSecret,
  assertSessionSecretConfigured,
  SessionAuthError,
} from "../server/sessionService.mjs";
import { createRateLimiter } from "../server/rateLimiter.mjs";
import {
  REWARD_UNLOCK_DURATION_MS,
  INITIAL_STARTER_PLAYBACK_MS,
  verifyPostbackSecret,
  extractTelegramIdFromEventId,
  ensureVerifiedTelegramUser,
  createPendingRewardSession,
  processRewardAttempt,
  getUserAccountAndHistory,
  getUserPlaybackStatus,
  RewardServiceError,
} from "../server/rewardService.mjs";
import { deleteApp, getApps } from "firebase-admin/app";
import { createTmaApiRouter } from "../server/app.mjs";
import netlifyDefaultHandler, { createTmaNetlifyWebHandler } from "../netlify/functions/tma.mjs";
import {
  resolveServiceAccountFromEnv,
  getCredentialMode,
  getFirebaseAdmin,
} from "../server/firebaseAdmin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buildSignedInitData(userObj, botToken, authDateSeconds) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDateSeconds));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(userObj));

  const pairs = [];
  for (const [k, v] of params.entries()) {
    pairs.push([k, v]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

/**
 * Serialized transactional in-memory Firestore mock simulating Firestore atomic transactions.
 */
function createInMemoryFirestore() {
  const store = new Map();
  let txQueue = Promise.resolve();

  function makeDocRef(docPath) {
    return {
      path: docPath,
      collection(subName) {
        return makeCollectionRef(`${docPath}/${subName}`);
      },
      async get() {
        await Promise.resolve();
        const val = store.get(docPath);
        return {
          exists: val !== undefined,
          id: docPath.split("/").pop(),
          data: () => (val === undefined ? undefined : structuredClone(val)),
        };
      },
    };
  }

  function makeCollectionRef(colPath) {
    return {
      doc(id) {
        return makeDocRef(`${colPath}/${id}`);
      },
      where(field, op, value) {
        assert.equal(op, "==");
        return {
          limit(maxCount) {
            return {
              async get() {
                await Promise.resolve();
                const prefix = `${colPath}/`;
                const docs = [];
                for (const [k, v] of store.entries()) {
                  if (k.startsWith(prefix) && !k.slice(prefix.length).includes("/")) {
                    if (v && v[field] === value) {
                      docs.push({
                        id: k.slice(prefix.length),
                        data: () => structuredClone(v),
                      });
                    }
                  }
                }
                return { docs: docs.slice(0, maxCount) };
              },
            };
          },
        };
      },
    };
  }

  return {
    _store: store,
    collection(colName) {
      return makeCollectionRef(colName);
    },
    runTransaction(fn) {
      const run = txQueue.then(async () => {
        const staged = new Map();
        const tx = {
          async get(ref) {
            await Promise.resolve();
            if (staged.has(ref.path)) {
              const val = staged.get(ref.path);
              return {
                exists: val !== undefined,
                id: ref.path.split("/").pop(),
                data: () => structuredClone(val),
              };
            }
            return ref.get();
          },
          set(ref, data, opts = {}) {
            const prev = staged.has(ref.path) ? staged.get(ref.path) : store.get(ref.path);
            if (opts.merge && prev) {
              staged.set(ref.path, { ...structuredClone(prev), ...structuredClone(data) });
            } else {
              staged.set(ref.path, structuredClone(data));
            }
          },
          update(ref, partial) {
            const prev = staged.has(ref.path) ? staged.get(ref.path) : store.get(ref.path);
            if (!prev) throw new Error(`Document not found: ${ref.path}`);
            staged.set(ref.path, { ...structuredClone(prev), ...structuredClone(partial) });
          },
        };
        const result = await fn(tx);
        for (const [k, v] of staged.entries()) {
          store.set(k, v);
        }
        return result;
      });
      txQueue = run.catch(() => {});
      return run;
    },
  };
}

async function startTestServer(db, { nowFn } = {}) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(
    "/api/tma",
    createTmaApiRouter({
      getAdmin: () => ({
        db,
        projectId: "novaplayer-17026",
        firestoreDatabaseId: "ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8",
      }),
      nowFn,
    })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Telegram initData HMAC-SHA256 verification accepts valid payload and rejects tampering/expiry", () => {
  const botToken = ["123456", "unit_test_secret"].join(":");
  const nowSec = 1_764_000_000;
  const validInitData = buildSignedInitData(
    { id: 987654321, first_name: "Alice", last_name: "Nova", username: "alicenova" },
    botToken,
    nowSec - 60
  );

  const verified = verifyTelegramInitData(validInitData, botToken, { nowSeconds: nowSec });
  assert.equal(verified.telegramId, "987654321");
  assert.equal(verified.telegramUsername, "alicenova");
  assert.equal(verified.displayName, "Alice Nova");
  assert.equal(verified.authDate, nowSec - 60);

  const tampered = validInitData.replace("987654321", "111111111");
  assert.throws(
    () => verifyTelegramInitData(tampered, botToken, { nowSeconds: nowSec }),
    TelegramAuthError
  );

  const expiredInitData = buildSignedInitData(
    { id: 987654321, first_name: "Alice" },
    botToken,
    nowSec - 4000
  );
  assert.throws(
    () => verifyTelegramInitData(expiredInitData, botToken, { nowSeconds: nowSec }),
    TelegramAuthError
  );

  assert.throws(
    () => verifyTelegramInitData(validInitData, "", { nowSeconds: nowSec }),
    TelegramAuthError
  );
});

test("Stateless 15-minute Bearer session tokens verify, reject tampering, and expire after 15 minutes", () => {
  const secret = "test_session_secret_at_least_32_bytes_long";
  const nowMs = 1_764_000_000_000;

  const issued = issueSessionToken(
    { telegramId: "987654321", telegramUsername: "alicenova" },
    { secret, nowMs }
  );
  assert.equal(issued.ttlMs, 15 * 60 * 1000);

  const verified = verifySessionToken(issued.token, { secret, nowMs: nowMs + 30_000 });
  assert.equal(verified.telegramId, "987654321");
  assert.equal(verified.telegramUsername, "alicenova");

  const parts = issued.token.split(".");
  const tamperedToken = `${parts[0]}.${parts[1]}x.${parts[2]}`;
  assert.throws(
    () => verifySessionToken(tamperedToken, { secret, nowMs: nowMs + 30_000 }),
    SessionAuthError
  );

  assert.throws(
    () => verifySessionToken(issued.token, { secret, nowMs: nowMs + 15 * 60 * 1000 + 1000 }),
    SessionAuthError
  );
});

test("Per-instance rate limiter enforces maxRequests and returns HTTP 429 with Retry-After", () => {
  let fakeNow = 1_764_000_000_000;
  const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2, nowFn: () => fakeNow });
  const headers = {};
  let statusCode = 200;
  let body = null;
  let nextCount = 0;

  const req = { ip: "203.0.113.10" };
  const res = {
    setHeader: (k, v) => {
      headers[k] = v;
    },
    status: (code) => {
      statusCode = code;
      return {
        json: (payload) => {
          body = payload;
        },
      };
    },
  };

  limiter(req, res, () => { nextCount += 1; });
  limiter(req, res, () => { nextCount += 1; });
  limiter(req, res, () => { nextCount += 1; });

  assert.equal(nextCount, 2);
  assert.equal(statusCode, 429);
  assert.equal(body.ok, false);
  assert.ok(Number(headers["Retry-After"]) >= 1);

  fakeNow += 61_000;
  limiter(req, res, () => { nextCount += 1; });
  assert.equal(nextCount, 3);
});

test("Monetag S2S postback endpoint verifies secret, valued impression, zone_id 12373380, click filtering, user binding, and idempotent retries", async () => {
  const db = createInMemoryFirestore();
  const prevBot = process.env.TELEGRAM_BOT_TOKEN;
  const prevSecret = process.env.SESSION_SECRET;
  const prevMonetagSecret = process.env.MONETAG_POSTBACK_SECRET;
  const prevZoneId = process.env.MONETAG_ZONE_ID;

  const botToken = ["111222", "monetag_test"].join(":");
  const sessionSecret = "monetag_test_session_secret_32bytes";
  const monetagSecret = "monetag_s2s_postback_secret_987654";
  const zoneId = "12373380";
  const fakeNowMs = 1_764_000_000_000;

  process.env.TELEGRAM_BOT_TOKEN = botToken;
  process.env.SESSION_SECRET = sessionSecret;
  process.env.MONETAG_POSTBACK_SECRET = monetagSecret;
  process.env.MONETAG_ZONE_ID = zoneId;

  const server = await startTestServer(db, { nowFn: () => fakeNowMs });

  try {
    const initDataA = buildSignedInitData(
      { id: 33445566, first_name: "MonetagUserA", username: "muser_a" },
      botToken,
      Math.floor(fakeNowMs / 1000) - 5
    );
    const initDataB = buildSignedInitData(
      { id: 77889900, first_name: "MonetagUserB", username: "muser_b" },
      botToken,
      Math.floor(fakeNowMs / 1000) - 4
    );

    const authResA = await fetch(`${server.baseUrl}/api/tma/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initDataA }),
    });
    assert.equal(authResA.status, 200);
    const authBodyA = await authResA.json();
    assert.equal(authBodyA.monetagZoneId, "12373380");
    const tokenA = authBodyA.sessionToken;

    const authResB = await fetch(`${server.baseUrl}/api/tma/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initDataB }),
    });
    assert.equal(authResB.status, 200);
    const { sessionToken: tokenB } = await authResB.json();

    // 1. Create pending Monetag session -> ymid embeds telegramId
    const sessRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ provider: "monetag", requestVar: "playback_unlock" }),
    });
    assert.equal(sessRes.status, 201);
    const { session } = await sessRes.json();
    assert.equal(extractTelegramIdFromEventId(session.eventId), "33445566");

    // 2. Wrong postback secret rejected with 403
    const badSecretRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=wrong&ymid=${encodeURIComponent(session.eventId)}&zone_id=${zoneId}&event_type=impression&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(badSecretRes.status, 403);

    // 3. Wrong or missing zone_id rejected with 400
    const badZoneRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&zone_id=0000000&event_type=impression&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(badZoneRes.status, 400);

    const missingZoneRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&event_type=impression&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(missingZoneRes.status, 400);

    // 4. Click event BEFORE impression must NOT grant reward or block subsequent valued impression
    const preClickRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&zone_id=${zoneId}&event_type=click&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(preClickRes.status, 200);
    const preClickBody = await preClickRes.json();
    assert.equal(preClickBody.credited, false);
    assert.equal(preClickBody.reason, "click_not_rewarded");

    // 5. Banner event must NOT grant reward
    const bannerRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&zone_id=${zoneId}&event_type=impression&ad_type=banner&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(bannerRes.status, 200);
    const bannerBody = await bannerRes.json();
    assert.equal(bannerBody.credited, false);
    assert.equal(bannerBody.reason, "banner_not_rewarded");

    // 6. Non-valued Monetag impression returns 200 without crediting
    const nonValuedSessRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ provider: "monetag" }),
    });
    const { session: nonValuedSess } = await nonValuedSessRes.json();
    const nonValuedRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(nonValuedSess.eventId)}&zone_id=${zoneId}&event_type=impression&reward_event_type=non_valued&telegram_id=33445566`
    );
    assert.equal(nonValuedRes.status, 200);
    const nonValuedBody = await nonValuedRes.json();
    assert.equal(nonValuedBody.credited, false);
    assert.equal(nonValuedBody.reason, "non_valued");

    // 7. Failed / rejected ad attempt cannot credit and blocks later completion on that ymid
    const failedSessRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ provider: "monetag" }),
    });
    const { session: failedSess } = await failedSessRes.json();
    const failedOutcomeRes = await fetch(`${server.baseUrl}/api/tma/reward`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ eventId: failedSess.eventId, status: "failed", provider: "monetag" }),
    });
    assert.equal(failedOutcomeRes.status, 400);
    const failedOutcomeBody = await failedOutcomeRes.json();
    assert.equal(failedOutcomeBody.credited, false);

    const latePostbackOnFailedRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(failedSess.eventId)}&zone_id=${zoneId}&event_type=impression&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(latePostbackOnFailedRes.status, 200);
    const latePostbackOnFailedBody = await latePostbackOnFailedRes.json();
    assert.equal(latePostbackOnFailedBody.credited, false);

    // 8. Valid valued Monetag impression grants +10m once, and concurrent retries stay idempotent (200)
    const postbackUrl = `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&zone_id=${zoneId}&event_type=impression&reward_event_type=valued&telegram_id=33445566`;
    const [r1, r2, r3] = await Promise.all([
      fetch(postbackUrl),
      fetch(postbackUrl),
      fetch(postbackUrl),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    const bodies = await Promise.all([r1.json(), r2.json(), r3.json()]);
    assert.equal(bodies.filter((b) => b.credited === true).length, 1);
    assert.equal(bodies.filter((b) => b.duplicate === true).length, 2);

    // 9. Click event AFTER valued impression must NOT grant an additional reward
    const postClickRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(session.eventId)}&zone_id=${zoneId}&event_type=click&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(postClickRes.status, 200);
    const postClickBody = await postClickRes.json();
    assert.equal(postClickBody.credited, false);

    // 10. Custom client-generated ymid bound to User A credits ONLY User A even if telegram_id query param is omitted
    const customYmid = `show_custom_${crypto.randomUUID()}`;
    const customSessRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        provider: "monetag",
        ymid: customYmid,
        requestVar: "playback_unlock",
      }),
    });
    assert.equal(customSessRes.status, 201);

    // User B cannot hijack User A's ymid
    const hijackSessRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenB}`,
      },
      body: JSON.stringify({ provider: "monetag", ymid: customYmid }),
    });
    assert.equal(hijackSessRes.status, 409);

    // Mismatched telegram_id in postback is rejected (400)
    const spoofedTgRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(customYmid)}&zone_id=${zoneId}&event_type=impression&reward_event_type=valued&telegram_id=77889900`
    );
    assert.equal(spoofedTgRes.status, 400);

    // Omitting telegram_id still resolves User A via server-stored monetagSessions mapping
    const customPostbackRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=${encodeURIComponent(customYmid)}&zone_id=${zoneId}&event_type=impression&reward_event_type=valued`
    );
    assert.equal(customPostbackRes.status, 200);
    const customPostbackBody = await customPostbackRes.json();
    assert.equal(customPostbackBody.credited, true);

    // 11. Verify User A received 2 unlocks (+20m total) and User B received 0
    const statusResA = await fetch(`${server.baseUrl}/api/tma/playback-status`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(statusResA.status, 200);
    const { playbackStatus: statusA } = await statusResA.json();
    assert.equal(statusA.rewardedAdCount, 2);
    assert.equal(
      statusA.rewardDeadlineMs,
      fakeNowMs + INITIAL_STARTER_PLAYBACK_MS + 2 * REWARD_UNLOCK_DURATION_MS
    );

    const statusResB = await fetch(`${server.baseUrl}/api/tma/playback-status`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(statusResB.status, 200);
    const { playbackStatus: statusB } = await statusResB.json();
    assert.equal(statusB.rewardedAdCount, 0);

    // 12. Unknown ymid returns 404 (never creates fake reward sessions)
    const unknownYmidRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=${monetagSecret}&ymid=ad_33445566_nonexistent&zone_id=${zoneId}&event_type=impression&reward_event_type=valued&telegram_id=33445566`
    );
    assert.equal(unknownYmidRes.status, 404);

    assert.equal(verifyPostbackSecret(monetagSecret, monetagSecret), true);
    assert.equal(verifyPostbackSecret("bad", monetagSecret), false);
  } finally {
    await server.close().catch(() => {});
    if (prevBot !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevBot;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret;
    else delete process.env.SESSION_SECRET;
    if (prevMonetagSecret !== undefined) process.env.MONETAG_POSTBACK_SECRET = prevMonetagSecret;
    else delete process.env.MONETAG_POSTBACK_SECRET;
    if (prevZoneId !== undefined) process.env.MONETAG_ZONE_ID = prevZoneId;
    else delete process.env.MONETAG_ZONE_ID;
  }
});

test("telegramUsers/{telegramId} records persist across re-authentication and block stale authDate replay", async () => {
  const db = createInMemoryFirestore();
  const t0 = 1_764_000_000_000;
  const auth0 = Math.floor(t0 / 1000);

  const created = await ensureVerifiedTelegramUser(
    db,
    {
      telegramId: "5550001",
      telegramUsername: "old_user",
      displayName: "Old Name",
      authDate: auth0,
    },
    { nowMs: t0 }
  );

  assert.equal(created.telegramId, "5550001");
  assert.equal(created.telegramUsername, "old_user");
  assert.equal(created.accountStatus, "active");
  assert.equal(created.rewardedAdCount, 0);
  assert.equal(created.unlockedPlaybackMs, INITIAL_STARTER_PLAYBACK_MS);
  assert.equal(created.rewardDeadlineMs, t0 + INITIAL_STARTER_PLAYBACK_MS);
  assert.equal(created.createdAt, t0);
  assert.ok(db._store.has("telegramUsers/5550001"));

  const t1 = t0 + 120_000;
  const auth1 = Math.floor(t1 / 1000);
  const reopened = await ensureVerifiedTelegramUser(
    db,
    {
      telegramId: "5550001",
      telegramUsername: "new_user",
      displayName: "New Name",
      authDate: auth1,
    },
    { nowMs: t1 }
  );

  assert.equal(reopened.createdAt, t0);
  assert.equal(reopened.telegramUsername, "new_user");
  assert.equal(reopened.rewardedAdCount, 0);
  assert.equal(reopened.rewardDeadlineMs, t0 + INITIAL_STARTER_PLAYBACK_MS);
  assert.equal(reopened.unlockedPlaybackMs, INITIAL_STARTER_PLAYBACK_MS - 120_000);

  await assert.rejects(
    () =>
      ensureVerifiedTelegramUser(
        db,
        {
          telegramId: "5550001",
          telegramUsername: "new_user",
          displayName: "New Name",
          authDate: auth0,
        },
        { nowMs: t1 + 5000 }
      ),
    RewardServiceError
  );
});

test("Deferred Monetag: /health returns 200 (monetagConfigured: false), core profile/history endpoints work, and ad endpoints gracefully return 503", async () => {
  const db = createInMemoryFirestore();
  const prevBot = process.env.TELEGRAM_BOT_TOKEN;
  const prevSecret = process.env.SESSION_SECRET;
  const prevMonetagSecret = process.env.MONETAG_POSTBACK_SECRET;
  const prevZoneId = process.env.MONETAG_ZONE_ID;

  const botToken = ["222333", "core_test"].join(":");
  const sessionSecret = "core_test_session_secret_32bytes";
  const fakeNowMs = 1_764_000_000_000;

  process.env.TELEGRAM_BOT_TOKEN = botToken;
  process.env.SESSION_SECRET = sessionSecret;
  delete process.env.MONETAG_POSTBACK_SECRET;
  delete process.env.MONETAG_ZONE_ID;

  const server = await startTestServer(db, { nowFn: () => fakeNowMs });

  try {
    const healthRes = await fetch(`${server.baseUrl}/api/tma/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.monetagConfigured, false);
    assert.equal(health.monetagZoneId, null);
    assert.equal("rewardWebhookConfigured" in health, false);

    // Protected routes require Bearer token
    for (const [method, endpoint] of [
      ["GET", "/api/tma/profile"],
      ["GET", "/api/tma/me"],
      ["GET", "/api/tma/reward-history"],
      ["GET", "/api/tma/playback-status"],
      ["POST", "/api/tma/ad-session"],
      ["POST", "/api/tma/reward"],
      ["POST", "/api/tma/logout"],
    ]) {
      const unauthRes = await fetch(`${server.baseUrl}${endpoint}`, { method });
      assert.equal(unauthRes.status, 401);
    }

    // Authenticate Telegram user without Monetag configured
    const initData = buildSignedInitData(
      { id: 99887766, first_name: "CoreUser", username: "coreuser" },
      botToken,
      Math.floor(fakeNowMs / 1000) - 5
    );
    const authRes = await fetch(`${server.baseUrl}/api/tma/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    });
    assert.equal(authRes.status, 200);
    const authBody = await authRes.json();
    assert.equal(authBody.monetagZoneId, null);
    assert.equal(authBody.userRecord.telegramId, "99887766");
    const token = authBody.sessionToken;

    // Profile and reward-history endpoints work cleanly
    const profileRes = await fetch(`${server.baseUrl}/api/tma/profile`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(profileRes.status, 200);
    const profileBody = await profileRes.json();
    assert.equal(profileBody.user.telegramId, "99887766");
    assert.equal(profileBody.playbackStatus.unlockedPlaybackMs, INITIAL_STARTER_PLAYBACK_MS);

    const historyRes = await fetch(`${server.baseUrl}/api/tma/reward-history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(historyRes.status, 200);
    const historyBody = await historyRes.json();
    assert.ok(Array.isArray(historyBody.rewardHistory));

    // Deferred ad-session & postback return 503 instead of crashing or simulating rewards
    const adSessionRes = await fetch(`${server.baseUrl}/api/tma/ad-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ provider: "monetag" }),
    });
    assert.equal(adSessionRes.status, 503);

    const postbackRes = await fetch(
      `${server.baseUrl}/api/tma/monetag/postback?secret=test&ymid=ad_99887766_abc&reward_event_type=valued`
    );
    assert.equal(postbackRes.status, 503);

    // Client-submitted "completed" reward claims are unconditionally rejected with 403
    const fakeCompleteRes = await fetch(`${server.baseUrl}/api/tma/reward`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ eventId: "ad_99887766_fake", status: "completed" }),
    });
    assert.equal(fakeCompleteRes.status, 403);
  } finally {
    await server.close().catch(() => {});
    if (prevBot !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevBot;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret;
    else delete process.env.SESSION_SECRET;
    if (prevMonetagSecret !== undefined) process.env.MONETAG_POSTBACK_SECRET = prevMonetagSecret;
    else delete process.env.MONETAG_POSTBACK_SECRET;
    if (prevZoneId !== undefined) process.env.MONETAG_ZONE_ID = prevZoneId;
    else delete process.env.MONETAG_ZONE_ID;
  }
});

test("Reward system: completed ad unlocks +10m, blocks concurrent duplicates, rejects unverified/incomplete ads", async () => {
  const db = createInMemoryFirestore();
  const t0 = 1_764_000_000_000;
  const telegramId = "7770001";

  await ensureVerifiedTelegramUser(
    db,
    {
      telegramId,
      telegramUsername: "tester",
      displayName: "Tester",
      authDate: Math.floor(t0 / 1000),
    },
    { nowMs: t0 }
  );

  const sessionUnverified = await createPendingRewardSession(db, { telegramId, nowMs: t0 });
  await assert.rejects(
    () =>
      processRewardAttempt(db, {
        telegramId,
        eventId: sessionUnverified.eventId,
        status: "completed",
        verifiedByServer: false,
        nowMs: t0 + 5000,
      }),
    RewardServiceError
  );

  const closedSession = await createPendingRewardSession(db, { telegramId, nowMs: t0 + 6000 });
  const closedRes = await processRewardAttempt(db, {
    telegramId,
    eventId: closedSession.eventId,
    status: "closed",
    verifiedByServer: false,
    nowMs: t0 + 8000,
  });
  assert.equal(closedRes.credited, false);
  assert.equal(closedRes.user.rewardedAdCount, 0);
  assert.equal(closedRes.user.rewardDeadlineMs, t0 + INITIAL_STARTER_PLAYBACK_MS);

  await assert.rejects(
    () =>
      processRewardAttempt(db, {
        telegramId,
        eventId: closedSession.eventId,
        status: "completed",
        verifiedByServer: true,
        nowMs: t0 + 9000,
      }),
    RewardServiceError
  );

  const validSession = await createPendingRewardSession(db, { telegramId, nowMs: t0 + 10_000 });

  const rewardTime = t0 + 20_000;
  const concurrentGrants = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      processRewardAttempt(db, {
        telegramId,
        eventId: validSession.eventId,
        status: "completed",
        verifiedByServer: true,
        nowMs: rewardTime + idx,
      })
    )
  );

  assert.equal(concurrentGrants.filter((r) => r.credited === true).length, 1);
  assert.equal(concurrentGrants.filter((r) => r.duplicate === true).length, 4);

  const account = await getUserAccountAndHistory(db, telegramId, { nowMs: rewardTime + 2000 });
  assert.equal(account.user.rewardedAdCount, 1);
  assert.equal(
    account.user.rewardDeadlineMs,
    t0 + INITIAL_STARTER_PLAYBACK_MS + REWARD_UNLOCK_DURATION_MS
  );
  assert.ok(account.rewardHistory.length >= 2);

  const playback = await getUserPlaybackStatus(db, telegramId, { nowMs: rewardTime + 2000 });
  assert.equal(playback.isExpired, false);
  assert.equal(playback.rewardedAdCount, 1);
});

test("Firestore security rules deny ALL direct client reads and writes", () => {
  const rulesPath = path.resolve(__dirname, "../../firestore.rules");
  const rules = fs.readFileSync(rulesPath, "utf8");

  assert.match(rules, /match \/{document=\*\*} \{\s*allow read, write: if false;/);
  assert.match(rules, /match \/telegramUsers\/\{telegramId\}/);
  assert.match(rules, /match \/rewardHistory\/\{eventId\}/);
  assert.doesNotMatch(rules, /allow\s+(read|get|list|write|create|update|delete)\s*:\s*if\s+(?!false\b)/);
});

test("Frontend js/ files contain zero Firebase SDK imports or server secrets", () => {
  const jsDir = path.resolve(__dirname, "../js");
  const files = fs.readdirSync(jsDir);
  assert.ok(!files.includes("firebaseClient.js"));
  assert.ok(!files.includes("firebaseConfig.js"));

  for (const file of files) {
    const content = fs.readFileSync(path.join(jsDir, file), "utf8");
    assert.doesNotMatch(content, /gstatic\.com\/firebasejs/);
    assert.doesNotMatch(content, /firebase-firestore/);
    assert.doesNotMatch(content, /signInWithCustomToken/);
    assert.doesNotMatch(
      content,
      /MONETAG_POSTBACK_SECRET|TELEGRAM_BOT_TOKEN|SESSION_SECRET|FIREBASE_SERVICE_ACCOUNT_JSON|FIREBASE_ADMIN_CREDENTIALS_JSON/
    );
  }
});

test("Server and Netlify v2 ESM handler refuse to run without fallback when SESSION_SECRET is missing", async () => {
  const prevSecret = process.env.SESSION_SECRET;
  try {
    delete process.env.SESSION_SECRET;
    assert.throws(() => getSessionSecret(), SessionAuthError);
    assert.throws(() => assertSessionSecretConfigured(), SessionAuthError);
    assert.throws(
      () => issueSessionToken({ telegramId: "123456", telegramUsername: "tester" }),
      SessionAuthError
    );
    await assert.rejects(
      () =>
        netlifyDefaultHandler(new Request("https://example.netlify.app/api/tma/health"), {
          ip: "127.0.0.1",
        }),
      SessionAuthError
    );
  } finally {
    if (prevSecret !== undefined) {
      process.env.SESSION_SECRET = prevSecret;
    } else {
      delete process.env.SESSION_SECRET;
    }
  }

  const serverEntry = path.resolve(__dirname, "../server.mjs");
  const result = spawnSync(process.execPath, [serverEntry], {
    env: { ...process.env, NODE_ENV: "production", SESSION_SECRET: "" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SESSION_SECRET/);
});

test("Netlify Functions v2 ESM handler preserves all /api/tma/* and /.netlify/functions/tma/* routes", async () => {
  const db = createInMemoryFirestore();
  const prevBot = process.env.TELEGRAM_BOT_TOKEN;
  const prevSecret = process.env.SESSION_SECRET;
  const prevMonetagSecret = process.env.MONETAG_POSTBACK_SECRET;
  const prevZoneId = process.env.MONETAG_ZONE_ID;
  const prevNetlify = process.env.NETLIFY;

  const botToken = ["333444", "netlify_test"].join(":");
  const sessionSecret = "netlify_test_session_secret_32bytes";
  const monetagSecret = "netlify_monetag_postback_secret";
  const zoneId = "7654321";
  const fakeNowMs = 1_764_000_000_000;

  process.env.TELEGRAM_BOT_TOKEN = botToken;
  process.env.SESSION_SECRET = sessionSecret;
  process.env.NETLIFY = "true";
  delete process.env.MONETAG_POSTBACK_SECRET;
  delete process.env.MONETAG_ZONE_ID;

  const netlifyHandler = createTmaNetlifyWebHandler({
    getAdmin: () => ({
      db,
      projectId: "novaplayer-17026",
      firestoreDatabaseId: "ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8",
    }),
    nowFn: () => fakeNowMs,
  });

  async function invoke(method, reqPath, { headers = {}, query = {}, body = undefined } = {}) {
    const url = new URL(`https://example.netlify.app${reqPath}`);
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, String(v));
    }
    const req = new Request(url.toString(), {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const response = await netlifyHandler(req, { ip: "198.51.100.42" });
    return {
      statusCode: response.status,
      body: await response.json(),
    };
  }

  try {
    // 1. Both Netlify path prefixes resolve /health
    const healthViaApi = await invoke("GET", "/api/tma/health");
    assert.equal(healthViaApi.statusCode, 200);
    assert.equal(healthViaApi.body.runtime, "netlify_functions");
    assert.equal(healthViaApi.body.monetagConfigured, false);

    const healthViaFn = await invoke("GET", "/.netlify/functions/tma/health");
    assert.equal(healthViaFn.statusCode, 200);
    assert.equal(healthViaFn.body.ok, true);

    // 2. Auth via Web Request JSON body + Telegram HMAC verification
    const initData = buildSignedInitData(
      { id: 44556677, first_name: "NetlifyUser", username: "netlifyuser" },
      botToken,
      Math.floor(fakeNowMs / 1000) - 5
    );
    const authRes = await invoke("POST", "/api/tma/auth", {
      body: { initData },
    });
    assert.equal(authRes.statusCode, 200);
    assert.equal(authRes.body.userRecord.telegramId, "44556677");
    const token = authRes.body.sessionToken;

    // 3. Profile, /me, reward-history, playback-status through Netlify handler
    const authHeader = { authorization: `Bearer ${token}` };
    const profileRes = await invoke("GET", "/api/tma/profile", { headers: authHeader });
    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.body.user.telegramId, "44556677");

    const meRes = await invoke("GET", "/.netlify/functions/tma/me", { headers: authHeader });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.body.user.telegramId, "44556677");

    const historyRes = await invoke("GET", "/api/tma/reward-history", { headers: authHeader });
    assert.equal(historyRes.statusCode, 200);

    const playbackRes = await invoke("GET", "/api/tma/playback-status", { headers: authHeader });
    assert.equal(playbackRes.statusCode, 200);

    // 4. Deferred Monetag returns 503 via Netlify function
    const deferredSess = await invoke("POST", "/api/tma/ad-session", {
      headers: authHeader,
      body: { provider: "monetag" },
    });
    assert.equal(deferredSess.statusCode, 503);

    // 5. Configured Monetag S2S reward grant + client completed rejection + logout + 404
    process.env.MONETAG_ZONE_ID = zoneId;
    process.env.MONETAG_POSTBACK_SECRET = monetagSecret;

    const adSessRes = await invoke("POST", "/api/tma/ad-session", {
      headers: authHeader,
      body: { provider: "monetag" },
    });
    assert.equal(adSessRes.statusCode, 201);
    const ymid = adSessRes.body.session.eventId;

    const postbackRes = await invoke("GET", "/api/tma/monetag/postback", {
      query: {
        secret: monetagSecret,
        ymid,
        zone_id: zoneId,
        event_type: "impression",
        reward_event_type: "valued",
        telegram_id: "44556677",
      },
    });
    assert.equal(postbackRes.statusCode, 200);
    assert.equal(postbackRes.body.credited, true);

    const fakeReward = await invoke("POST", "/api/tma/reward", {
      headers: authHeader,
      body: { eventId: "ad_44556677_spoof", status: "completed" },
    });
    assert.equal(fakeReward.statusCode, 403);

    const logoutRes = await invoke("POST", "/api/tma/logout", { headers: authHeader });
    assert.equal(logoutRes.statusCode, 200);

    const notFoundRes = await invoke("GET", "/api/tma/unknown-route");
    assert.equal(notFoundRes.statusCode, 404);
  } finally {
    if (prevBot !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevBot;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (prevSecret !== undefined) process.env.SESSION_SECRET = prevSecret;
    else delete process.env.SESSION_SECRET;
    if (prevMonetagSecret !== undefined) process.env.MONETAG_POSTBACK_SECRET = prevMonetagSecret;
    else delete process.env.MONETAG_POSTBACK_SECRET;
    if (prevZoneId !== undefined) process.env.MONETAG_ZONE_ID = prevZoneId;
    else delete process.env.MONETAG_ZONE_ID;
    if (prevNetlify !== undefined) process.env.NETLIFY = prevNetlify;
    else delete process.env.NETLIFY;
  }
});

test("Firebase env credential resolver validates canonical FIREBASE_SERVICE_ACCOUNT_JSON only", () => {
  const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const prevLegacy = process.env.FIREBASE_ADMIN_CREDENTIALS_JSON;

  try {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_ADMIN_CREDENTIALS_JSON;
    assert.equal(getCredentialMode(), "application_default_credentials");
    assert.equal(resolveServiceAccountFromEnv("novaplayer-17026"), null);

    // Legacy / alternate variable name must not be used
    process.env.FIREBASE_ADMIN_CREDENTIALS_JSON = "{}";
    assert.equal(getCredentialMode(), "application_default_credentials");
    assert.equal(resolveServiceAccountFromEnv("novaplayer-17026"), null);
    delete process.env.FIREBASE_ADMIN_CREDENTIALS_JSON;

    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = "{not-valid-json";
    assert.equal(getCredentialMode(), "service_account_env");
    assert.throws(
      () => resolveServiceAccountFromEnv("novaplayer-17026"),
      /Invalid FIREBASE_SERVICE_ACCOUNT_JSON/
    );

    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: "novaplayer-17026",
      client_email: "sa@novaplayer-17026.iam.gserviceaccount.com",
    });
    assert.throws(
      () => resolveServiceAccountFromEnv("novaplayer-17026"),
      /missing client_email or private_key/
    );

    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: "wrong-project-id",
      client_email: "sa@wrong-project-id.iam.gserviceaccount.com",
      private_key: "DUMMY_TEST_KEY_DATA",
    });
    assert.throws(
      () => resolveServiceAccountFromEnv("novaplayer-17026"),
      /does not match configured project/
    );

    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: "novaplayer-17026",
      client_email: "sa@novaplayer-17026.iam.gserviceaccount.com",
      private_key: privateKey.replace(/\n/g, "\\n"),
    });
    assert.equal(getCredentialMode(), "service_account_env");
    const credential = resolveServiceAccountFromEnv("novaplayer-17026");
    assert.ok(credential);
  } finally {
    if (prevJson !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    else delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (prevLegacy !== undefined) process.env.FIREBASE_ADMIN_CREDENTIALS_JSON = prevLegacy;
    else delete process.env.FIREBASE_ADMIN_CREDENTIALS_JSON;
  }
});

test("Firebase Admin credential initialization works when project_id is omitted from FIREBASE_SERVICE_ACCOUNT_JSON", async () => {
  const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const createdAppsBefore = getApps().slice();

  try {
    for (const app of createdAppsBefore) {
      await deleteApp(app);
    }

    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: "sa@novaplayer-17026.iam.gserviceaccount.com",
      private_key: privateKey.replace(/\n/g, "\\n"),
    });

    assert.equal(getCredentialMode(), "service_account_env");
    const credential = resolveServiceAccountFromEnv("novaplayer-17026");
    assert.ok(credential);

    const admin = getFirebaseAdmin();
    assert.equal(admin.projectId, "novaplayer-17026");
    assert.equal(
      admin.firestoreDatabaseId,
      "ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8"
    );
    assert.equal(admin.app.options.projectId, "novaplayer-17026");
    assert.ok(admin.app.options.credential);
    assert.ok(admin.db);
  } finally {
    for (const app of getApps()) {
      await deleteApp(app);
    }
    if (prevJson !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    else delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  }
});

test("Netlify build publishes clean dist/ with only public frontend files and resolves publish = dist", () => {
  const tmaRoot = path.resolve(__dirname, "..");
  const netlifyToml = fs.readFileSync(path.join(tmaRoot, "netlify.toml"), "utf8");
  assert.match(netlifyToml, /command\s*=\s*"npm run build"/);
  assert.match(netlifyToml, /publish\s*=\s*"dist"/);
  assert.match(netlifyToml, /functions\s*=\s*"netlify\/functions"/);

  const buildRun = spawnSync("npm", ["run", "build"], {
    cwd: tmaRoot,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(buildRun.status, 0, buildRun.stderr);

  const distDir = path.join(tmaRoot, "dist");
  const distEntries = fs.readdirSync(distDir).sort();
  assert.deepEqual(distEntries, ["index.html", "js", "styles.css"]);

  const jsFiles = fs.readdirSync(path.join(distDir, "js")).sort();
  assert.deepEqual(jsFiles, ["apiClient.js", "app.js", "rewardManager.js", "telegram.js"]);
});

test("Frontend index.html includes Monetag SDK once in <head> and unlock flow uses playback_unlock safely", () => {
  const tmaRoot = path.resolve(__dirname, "..");
  const html = fs.readFileSync(path.join(tmaRoot, "index.html"), "utf8");
  const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(html);
  assert.ok(headMatch, "<head> section must exist");

  const sdkMatches = headMatch[1].match(/libtl\.com\/sdk\.js/g) || [];
  assert.equal(sdkMatches.length, 1, "Monetag SDK script tag must appear exactly once in <head>");
  assert.match(
    headMatch[1],
    /<script\s+src='\/\/libtl\.com\/sdk\.js'\s+data-zone='12373380'\s+data-sdk='show_12373380'><\/script>/
  );

  const appJs = fs.readFileSync(path.join(tmaRoot, "js/app.js"), "utf8");
  assert.match(appJs, /requestVar:\s*"playback_unlock"/);
  assert.match(appJs, /apiClient\.createRewardSession\("monetag",\s*ymid,\s*"playback_unlock"\)/);
  assert.match(appJs, /apiClient\.pollForVerifiedReward\(/);
  assert.match(appJs, /syncUnlockDialogState\("loading"/);
  assert.match(appJs, /syncUnlockDialogState\("verifying"/);
  assert.match(appJs, /syncUnlockDialogState\("success"/);
  assert.match(appJs, /syncUnlockDialogState\("failure"/);
  assert.doesNotMatch(appJs, /show_12373380\s*\(/);
});


