import net from 'net';

// First four 16-bit groups of an IPv6 address (its /64 prefix), expanded.
function ipv6Prefix64(address) {
  let text = address.toLowerCase().split('%')[0];
  const v4Tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const [a, b, c, d] = v4Tail[1].split('.').map(Number);
    text = text.slice(0, -v4Tail[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : (tail ? tail.split(':') : []);
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups];
  return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':');
}

// Rate-limit key for a client IP. IPv6 clients are grouped by /64: one
// subscriber usually holds a whole /64, so keying on the full address let a
// single client rotate addresses to reset every per-IP limit.
export function normalizeRateLimitIp(value) {
  const ip = String(value || 'unknown').split(',')[0].trim();
  const lower = ip.toLowerCase();
  let normalized = ip;
  if (lower.startsWith('::ffff:')) {
    normalized = lower.slice(7);
  } else {
    const expanded = lower.match(/^(?:0{1,4}:){5}ffff:(.+)$/);
    if (expanded) normalized = expanded[1];
  }
  const hexMapped = normalized.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped && (lower.startsWith('::ffff:') || /^(?:0{1,4}:){5}ffff:/.test(lower))) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    normalized = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  if (net.isIPv4(normalized)) return normalized;
  if (net.isIPv6(normalized)) return `${ipv6Prefix64(normalized)}::/64`;
  return normalized || 'unknown';
}

export function jsonRateLimitHandler(_req, res) {
  res.status(429).json({
    success: false,
    error: 'Too many requests. Please try again later.',
    code: 'RATE_LIMITED'
  });
}

// Per-instance fixed-window counters. Session affinity does not keep a client
// on one Cloud Run instance (issue #134), so a limiter on this store admits up
// to max-instances times its limit. The cost-bearing limiters pass a shared
// store (server/sharedCounters.js) that falls back to this one; the cheap,
// high-volume guards stay per instance.
export function createMemoryRateLimitStore(windowMs, { sweepIntervalMs = 60 * 1000, maxEntries = 50_000 } = {}) {
  const hits = new Map();
  let nextSweepAt = 0;

  function sweep(now) {
    nextSweepAt = now + sweepIntervalMs;
    for (const [existingKey, entry] of hits) {
      if (entry.resetTime.getTime() <= now) hits.delete(existingKey);
    }
  }

  return {
    async increment(key) {
      const now = Date.now();
      // Periodic (not per-request) sweep so expired keys cannot accumulate.
      if (now >= nextSweepAt) {
        sweep(now);
      }
      let entry = hits.get(key);
      if (!entry || entry.resetTime.getTime() <= now) {
        if (!entry && hits.size >= maxEntries) {
          sweep(now);
          while (hits.size >= maxEntries) {
            hits.delete(hits.keys().next().value);
          }
        }
        entry = { totalHits: 0, resetTime: new Date(now + windowMs) };
        hits.set(key, entry);
      }
      entry.totalHits += 1;
      return entry;
    },
    size() {
      return hits.size;
    }
  };
}

function secondsUntil(resetTime) {
  const resetMs = resetTime instanceof Date
    ? resetTime.getTime()
    : new Date(resetTime).getTime();
  if (!Number.isFinite(resetMs)) return 1;
  return Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
}

function setRateLimitHeaders(res, { max, remaining, resetSeconds, windowMs }) {
  res.setHeader('RateLimit-Policy', `${max};w=${Math.ceil(windowMs / 1000)}`);
  res.setHeader('RateLimit-Limit', String(max));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
  res.setHeader('RateLimit-Reset', String(resetSeconds));
}

export function createRateLimiter({
  windowMs,
  max,
  keyGenerator,
  handler = jsonRateLimitHandler,
  skip = () => false,
  name = 'generic',
  store
}) {
  if (typeof keyGenerator !== 'function') {
    throw new TypeError('createRateLimiter requires a keyGenerator function');
  }
  const limiterStore = store || createMemoryRateLimitStore(windowMs);
  return async (req, res, next) => {
    try {
      if (skip(req)) return next();
      const key = await keyGenerator(req);
      const result = await limiterStore.increment(key);
      const totalHits = result.totalHits ?? result.count ?? 0;
      const resetTime = result.resetTime ?? new Date(Date.now() + windowMs);
      const resetSeconds = secondsUntil(resetTime);
      setRateLimitHeaders(res, {
        max,
        remaining: max - totalHits,
        resetSeconds,
        windowMs
      });
      if (totalHits > max) return handler(req, res);
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function createRateLimiterFactory({
  defaultKeyGenerator,
  defaultHandler = jsonRateLimitHandler
}) {
  return function makeLimiter({
    windowMs,
    max,
    keyGenerator = defaultKeyGenerator,
    handler = defaultHandler,
    skip,
    name = 'generic',
    store = createMemoryRateLimitStore(windowMs)
  }) {
    return createRateLimiter({
      windowMs,
      max,
      keyGenerator,
      handler,
      skip,
      name,
      store
    });
  };
}
