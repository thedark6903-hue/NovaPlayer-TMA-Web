/**
 * Basic per-instance in-memory fixed-window rate limiter for low-traffic MVP (Netlify Functions / single Node instance).
 */
export function createRateLimiter({
  windowMs = 60_000,
  maxRequests = 60,
  keyFn = (req) =>
    req.headers?.["x-nf-client-connection-ip"] ||
    req.ip ||
    req.socket?.remoteAddress ||
    "unknown",
  message = "Too many requests. Please slow down.",
  nowFn = () => Date.now(),
} = {}) {
  const buckets = new Map();
  const MAX_BUCKETS = 5_000;

  function pruneExpired(now) {
    if (buckets.size === 0) return;
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(k);
      }
    }
    if (buckets.size > MAX_BUCKETS) {
      const overflow = buckets.size - MAX_BUCKETS;
      let removed = 0;
      for (const k of buckets.keys()) {
        buckets.delete(k);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = nowFn();
    if (buckets.size > 500) {
      pruneExpired(now);
    }

    const rawKey = String(keyFn(req) || "unknown").slice(0, 128);
    let entry = buckets.get(rawKey);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(rawKey, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, maxRequests - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader("X-RateLimit-Limit", String(maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > maxRequests) {
      res.setHeader("Retry-After", String(resetSeconds));
      return res.status(429).json({
        ok: false,
        error: message,
        retryAfterSeconds: resetSeconds,
      });
    }

    next();
  };
}
