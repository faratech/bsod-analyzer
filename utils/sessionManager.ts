// Session management for analyzer page
let sessionInitialized = false;
let lastRefreshTime = 0;
let refreshInterval: ReturnType<typeof setInterval> | null = null;
const SESSION_INVALID_EVENT = 'bsod-session-invalid';

// Refresh session every 20 minutes (session expires in 1 hour)
const REFRESH_INTERVAL_MS = 20 * 60 * 1000;
// Minimum time between refreshes (prevent rapid refreshes)
const MIN_REFRESH_GAP_MS = 5 * 60 * 1000;

function clearTurnstileHintCookie(): void {
  document.cookie = 'bsod_turnstile_verified=; Max-Age=0; path=/; SameSite=Lax';
}

export function hasTurnstileHint(): boolean {
  return document.cookie
    .split(';')
    .some(cookie => cookie.trim().startsWith('bsod_turnstile_verified=true'));
}

// Bumped whenever the session the client holds may have changed identity: a
// newly minted session (Turnstile verification, forum SSO exchange) or a
// cleared one. File handles are signed for the session that uploaded the dump,
// so a kept WinDBG result is reusable only within one generation (#341).
let sessionGeneration = 0;

export function getSessionGeneration(): number {
  return sessionGeneration;
}

// Call when the server answered with a new session cookie (new session id).
export function noteNewSession(): void {
  sessionGeneration++;
}

export function clearSessionState(notify: boolean = true): void {
  sessionGeneration++;
  sessionInitialized = false;
  lastRefreshTime = 0;
  clearTurnstileHintCookie();
  if (notify) {
    window.dispatchEvent(new CustomEvent(SESSION_INVALID_EVENT));
  }
}

export function onSessionInvalid(listener: () => void): () => void {
  const handler = () => listener();
  window.addEventListener(SESSION_INVALID_EVENT, handler);
  return () => window.removeEventListener(SESSION_INVALID_EVENT, handler);
}

// Concurrent callers share one request. Several components initialise the session
// as they mount (FileUploader, the analyzer's existing-session check, useAnalysis),
// and every call site passes force=true, which bypasses the `sessionInitialized`
// guard above. Without coalescing, one page load fired ~8 GET /api/auth/session
// calls in a few seconds and two or three reloads exhausted the shared auth
// limiter (20 requests / 10 min), leaving the client stuck on 429 with no session.
// `force` still bypasses the cached result, but never duplicates a live request.
let inFlightInit: Promise<boolean> | null = null;

export async function initializeSession(force: boolean = false): Promise<boolean> {
  if (sessionInitialized && !force) {
    console.log('[Session] Already initialized, skipping');
    return true;
  }

  if (inFlightInit) {
    console.log('[Session] Initialization already in flight, joining it');
    return inFlightInit;
  }

  inFlightInit = requestSession();
  try {
    return await inFlightInit;
  } finally {
    inFlightInit = null;
  }
}

async function requestSession(): Promise<boolean> {
  try {
    console.log('[Session] Initializing session...');
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      credentials: 'include' // Important: include cookies
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (data.code === 'TURNSTILE_REQUIRED') {
        // This is expected - user needs to complete Turnstile first
        clearSessionState(sessionInitialized || hasTurnstileHint());
        return false;
      }
      console.error('[Session] Init failed:', response.status, data);
      throw new Error('Failed to initialize session');
    }

    const data = await response.json();
    if (data.success) {
      sessionInitialized = true;
      console.log('[Session] Initialized successfully');
      return true;
    }

    console.error('[Session] Init returned success=false');
    return false;
  } catch (error) {
    console.error('[Session] Initialization error:', error);
    return false;
  }
}

// Handle session errors in API responses. True means re-initializing the
// session and retrying once is worthwhile; TURNSTILE_REQUIRED clears the state
// but returns false, because only a new security check can help.
export function handleSessionError(error: { code?: string; [key: string]: unknown }): boolean {
  if (error.code === 'NO_SESSION' || error.code === 'INVALID_SESSION') {
    // Session expired or invalid - need to re-initialize
    clearSessionState();
    return true;
  }
  if (error.code === 'TURNSTILE_REQUIRED') {
    clearSessionState();
  }
  return false;
}

// Force reset session state (for manual recovery)
export function resetSession(): void {
  clearSessionState();
}

export function markSessionInitialized(): void {
  sessionInitialized = true;
  lastRefreshTime = Date.now();
}

// Silently refresh session to keep it alive
async function refreshSession(): Promise<boolean> {
  const now = Date.now();

  // Don't refresh too frequently
  if (now - lastRefreshTime < MIN_REFRESH_GAP_MS) {
    return true;
  }

  try {
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      credentials: 'include'
    });

    if (response.ok) {
      lastRefreshTime = now;
      console.log('[Session] Refreshed successfully');
      return true;
    }

    // Only a 401 means the session is gone. A 429 from the shared auth
    // limiter or a transient 5xx says nothing about the session, and
    // invalidating on it aborted the in-flight analysis and sent the user
    // back to the security check.
    if (response.status === 401) {
      clearSessionState();
      return false;
    }
    console.warn('[Session] Refresh skipped after transient failure:', response.status);
    return true;
  } catch {
    // Network error - don't invalidate session, just skip refresh
    return true;
  }
}

// Handle visibility change - refresh when user returns to tab
function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible' && sessionInitialized) {
    const timeSinceRefresh = Date.now() - lastRefreshTime;
    // Refresh if it's been more than half the interval since last refresh
    if (timeSinceRefresh > REFRESH_INTERVAL_MS / 2) {
      refreshSession();
    }
  }
}

// Owners currently keeping the refresh timer alive. The timer stops only when
// the LAST owner releases it: previously, unmounting one page stopped the
// module-global timer other components had started.
const refreshOwners = new Set<string>();

// Start automatic session refresh (call after successful init)
export function startSessionRefresh(owner = 'default'): void {
  refreshOwners.add(owner);
  if (refreshInterval) return; // Already running

  lastRefreshTime = Date.now();

  // Periodic refresh while tab is visible
  refreshInterval = setInterval(() => {
    if (document.visibilityState === 'visible' && sessionInitialized) {
      refreshSession();
    }
  }, REFRESH_INTERVAL_MS);

  // Refresh when user returns to tab after being away
  document.addEventListener('visibilitychange', handleVisibilityChange);

  console.log('[Session] Auto-refresh started (every 20 min when active)');
}

// Release this owner's claim on the refresh timer
export function stopSessionRefresh(owner = 'default'): void {
  refreshOwners.delete(owner);
  if (refreshOwners.size > 0) return; // someone else still needs it

  if (refreshInterval) {
    clearInterval(refreshInterval);
    refreshInterval = null;
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange);
}
