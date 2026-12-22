// Tiny module-level mirror of the signed-in user's tier, so non-React modules
// (e.g. the analysis orchestrator in geminiProxy.ts) can branch on premium
// status without prop-drilling. The authoritative gate is always server-side;
// this is only a client-side optimization/UX hint. AuthProvider keeps it in
// sync via setClientTier().

export type Tier = 'anon' | 'forum' | 'premium';

let currentTier: Tier = 'anon';

let markTierKnown: () => void = () => {};
const tierKnown = new Promise<void>(resolve => { markTierKnown = resolve; });

export function setClientTier(tier: Tier): void {
  currentTier = tier;
  markTierKnown();
}

// Longer than silentWhoami's 3.5 s, leaving time for the token exchange.
const TIER_WAIT_MS = 5000;

/**
 * Resolves once AuthProvider has reported a tier, the signal aborts, or
 * TIER_WAIT_MS passes. Running out counts as known, so later files of the same
 * batch do not wait again. Call it only when forum sign-in is on: nothing
 * reports a tier otherwise.
 */
export function waitForTier(signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(markTierKnown, TIER_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
    tierKnown.then(done);
  });
}

export function getClientTier(): Tier {
  return currentTier;
}

export function isPremiumTier(): boolean {
  return currentTier === 'premium';
}
