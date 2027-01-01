import { isOpenAIFreeTier } from '../services/aiProvider.js';

// What one OpenAI free-tier attempt cost (issue #258): the tokens to add to the
// local tally and whether billed-tier traffic was served, read from either a
// returned response or a thrown error (an empty completion is billed too, so
// the adapter attaches serviceTier/usageMetadata to its error).
export function openAIFreeUsage(responseOrError) {
  const tier = typeof responseOrError?.serviceTier === 'string' ? responseOrError.serviceTier : null;
  const total = Number(responseOrError?.usageMetadata?.totalTokenCount);
  const free = isOpenAIFreeTier(tier);
  return {
    used: Number.isFinite(total) && total > 0 ? Math.floor(total) : 0,
    serviceTier: tier,
    free,
    // An absent tier is not evidence either way: recordAttempt bounds it (#211).
    billed: tier !== null && !free
  };
}

// Tokens served without a service_tier that are tolerated since the last
// response that confirmed the free tier (issue #211): roughly ten analyses, so a
// response or two missing the field never closes the route, while traffic that
// may be billed stops being sent soon.
const UNVERIFIED_TOKEN_ALLOWANCE = 250_000;
// Counted for a response that reports neither tier nor usage: about one analysis.
const UNMETERED_RESPONSE_TOKENS = 25_000;

function utcDayKey(date) {
  return date.toISOString().slice(0, 10);
}

// This instance's view of today's OpenAI free-tier spend (issue #291). The
// org-wide Usage API total is cached for minutes, so the gate projects
//   orgUsed + (localUsed - localAtRefresh) + inFlight + estimate
// where localAtRefresh is the local tally when that read started (tokens
// recorded during the read are counted twice, which errs on the safe side) and
// inFlight is the estimate of every request admitted but not yet recorded.
// Without a usable org total for today it falls back to the local tally plus
// in-flight against this instance's shard of the threshold.
export function createOpenAIFreeBudget({
  dailyCap,
  safetyBuffer,
  shards = 1,
  now = () => new Date()
} = {}) {
  const threshold = dailyCap - safetyBuffer;
  const shardCount = Number.isFinite(shards) && shards >= 1 ? shards : 1;
  const tally = { day: '', used: 0 };
  // Tokens of responses without a tier. Kept apart from the tally because the org
  // total counts free-tier tokens only: if these were billed, a refresh would
  // make them vanish from the projection.
  const unverified = { day: '', used: 0, sinceConfirmed: 0 };
  let org = null; // { day, used, localAtRefresh }
  let inFlight = 0;
  const open = new Set();

  function localUsed() {
    return tally.day === utcDayKey(now()) ? tally.used : 0;
  }

  function recordTokens(tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n <= 0) return;
    const day = utcDayKey(now());
    if (tally.day !== day) {
      tally.day = day;
      tally.used = 0;
    }
    tally.used += n;
  }

  function unverifiedToday() {
    const day = utcDayKey(now());
    if (unverified.day !== day) Object.assign(unverified, { day, used: 0, sinceConfirmed: 0 });
    return unverified;
  }

  // Tally one attempt (returned response or thrown error).
  function recordAttempt(responseOrError) {
    const usage = openAIFreeUsage(responseOrError);
    if (usage.serviceTier === null) {
      const served = typeof responseOrError?.text === 'string';
      const used = usage.used || (served ? UNMETERED_RESPONSE_TOKENS : 0);
      const today = unverifiedToday();
      today.used += used;
      today.sinceConfirmed += used;
      return { ...usage, used };
    }
    recordTokens(usage.used);
    if (usage.free) unverifiedToday().sinceConfirmed = 0;
    return usage;
  }

  // Record a Usage API read; null (unavailable) clears it. When a refresh
  // started on a previous UTC day and returned after midnight, discard the
  // stale-day total rather than stamping yesterday's count onto today (#471).
  function setOrgUsage(used, localAtRefresh = localUsed(), refreshDay = utcDayKey(now())) {
    const n = Number(used);
    if (used === null || used === undefined || !Number.isFinite(n)) {
      org = null;
      return;
    }
    const today = utcDayKey(now());
    const day = typeof refreshDay === 'string' && refreshDay ? refreshDay : today;
    if (day !== today) return;
    org = { day, used: n, localAtRefresh: Number(localAtRefresh) || 0 };
  }

  function currentOrg() {
    return org && org.day === utcDayKey(now()) ? org : null;
  }

  function projected(estimatedTokens = 0) {
    const estimate = Math.max(0, Number(estimatedTokens) || 0);
    const local = localUsed();
    const pending = unverifiedToday().used + inFlight + estimate;
    const current = currentOrg();
    if (current) {
      return current.used + Math.max(0, local - current.localAtRefresh) + pending;
    }
    return local + pending;
  }

  function limit() {
    return currentOrg() ? threshold : threshold / shardCount;
  }

  // Admit a request and hold its estimate until release(); null when the
  // projection would cross the threshold, or too much was served without a
  // service_tier since the free tier was last confirmed. A lower-priority caller passes a
  // `fraction` < 1: it is admitted only while total usage, everyone's included,
  // is under that share of the threshold, so it yields to the analyses.
  function tryReserve(estimatedTokens, { fraction = 1 } = {}) {
    const tokens = Math.max(0, Number(estimatedTokens) || 0);
    const share = Number.isFinite(fraction) && fraction > 0 && fraction < 1 ? fraction : 1;
    if (unverifiedToday().sinceConfirmed >= UNVERIFIED_TOKEN_ALLOWANCE) return null;
    if (projected(tokens) > limit() * share) return null;
    const reservation = { tokens };
    inFlight += tokens;
    open.add(reservation);
    return reservation;
  }

  function release(reservation) {
    if (!reservation || !open.delete(reservation)) return;
    inFlight = Math.max(0, inFlight - reservation.tokens);
  }

  return { localUsed, recordTokens, recordAttempt, setOrgUsage, projected, tryReserve, release };
}
