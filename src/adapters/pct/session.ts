/**
 * PCT service-account session.
 *
 * Same shape as the KLIP and JPS sessions - credential in memory only, one re-login on
 * 401, a second 401 flips to degraded - and separate code by the same decision.
 *
 * THE LOGIN SHAPE, read from the PCT source (modules/auth, 10 Dec 2026):
 *
 *   POST /auth/local/login  {"email": ..., "password": ...}      <- email, NOT username
 *   200, body {userId, email, displayName}                       <- NO token in the body
 *   Set-Cookie: pct_sid=<opaque 32-byte id>; Path=/; HttpOnly; SameSite=Lax
 *               (named __Host-pct_sid when PCT runs with a Secure cookie)
 *
 * The cookie is an opaque Redis session id, not a JWT, and it has NO Max-Age: PCT expires
 * it server-side after 60 minutes idle or 12 hours absolute (its defaults). There is no
 * expiry to read, so the session is renewed on age instead - before either limit - and
 * the 401 path stays the backstop. No X-PCT-Background header is sent, so each use keeps
 * the idle timer alive.
 *
 * THREE THINGS THAT SHAPE THIS FILE:
 *
 * 1. LOGIN IS RATE LIMITED (10 per minute per client IP) AND LOCKS OUT (5 failures lock
 *    the account for 15 minutes). Concurrent logins are collapsed through `inFlightLogin`
 *    and a failed login is never retried: a retry loop would lock the service account.
 *
 * 2. A NEW ACCOUNT MUST CHANGE ITS PASSWORD. An admin-created PCT account carries
 *    must_change_password, and until it is cleared every data route answers 403
 *    password-change-required while the LOGIN SUCCEEDS. Reported by name, because "403"
 *    alone reads like a role problem.
 *
 * 3. 403 IS NOT A DEAD CREDENTIAL. PCT answers 403 for a role, scope or page grant the
 *    route needs. Those leave the session healthy for other tools, so they do not flip
 *    degraded - only a refused login or a 401 after a fresh login does.
 */
import { cfg } from './../../core/config.js';
import { logger } from './../../core/logger.js';
import { invalidParams } from './../../core/errors.js';
import { Semaphore } from './../../core/semaphore.js';
import { pctRequest, pctConfigured, pctErrors, type PctResponse } from './client.js';
import { PCT_LOGIN_PATH } from './routes.js';

/** Separate from KLIP's and JPS's: one upstream must not starve another. */
export const pctFetchSemaphore = new Semaphore(cfg.PCT_FETCH_CONCURRENCY);

/** Renew after this long unused: inside PCT's 60-minute idle timeout. */
const IDLE_REFRESH_MS = 50 * 60 * 1000;
/** Renew after this long regardless: inside PCT's 12-hour absolute timeout. */
const ABSOLUTE_REFRESH_MS = 11 * 60 * 60 * 1000;

interface CachedSession {
  /** "name=value", ready for the Cookie header. */
  cookie: string;
  obtainedAt: number;
  lastUsedAt: number;
}

let cached: CachedSession | undefined;
let inFlightLogin: Promise<string> | undefined;
let degraded = false;

export function isPctDegraded(): boolean {
  return degraded;
}

/** Clears the session. Used by tests and by credential rotation. */
export function resetPctSession(): void {
  cached = undefined;
  inFlightLogin = undefined;
  degraded = false;
}

/**
 * The session cookie from Set-Cookie: the configured name, or its __Host- / __Secure-
 * form. Everything else is ignored by exact name rather than by pattern.
 */
function extractSession(setCookie: readonly string[]): { name: string; value: string } | null {
  const base = cfg.PCT_SESSION_COOKIE;
  const names = new Set([base, `__Host-${base}`, `__Secure-${base}`]);
  for (const raw of setCookie) {
    const [pair] = raw.split(';');
    if (pair === undefined) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (names.has(name) && value.length > 0) return { name, value };
  }
  return null;
}

/** PCT answers application/problem+json { type: "/problems/<code>", detail }. */
function problemOf(data: unknown): { code: string | null; detail: string | null } {
  let body = data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return { code: null, detail: null };
    }
  }
  if (body === null || typeof body !== 'object') return { code: null, detail: null };
  const b = body as { type?: unknown; detail?: unknown };
  const code = typeof b.type === 'string' ? (b.type.split('/').pop() ?? null) : null;
  const detail = typeof b.detail === 'string' ? b.detail.slice(0, 200) : null;
  return { code, detail };
}

async function login(): Promise<string> {
  if (!pctConfigured()) throw pctErrors.notConfigured();

  const res = await pctRequest<unknown>('POST', PCT_LOGIN_PATH, {
    body: { email: cfg.PCT_SVC_USER, password: cfg.PCT_SVC_PASS },
    retries: 0,
  });

  if (res.status === 404) throw pctErrors.routeMissing(PCT_LOGIN_PATH, 404);
  if (res.status === 429) {
    // Not degraded: the credential may be fine, the login window is just full.
    throw pctErrors.unavailable('PCT is rate-limiting sign-ins from this address; try again in a minute');
  }
  if (res.status >= 400) {
    degraded = true;
    const { code } = problemOf(res.data);
    logger.error({ status: res.status, problem: code, user: cfg.PCT_SVC_USER }, 'PCT refused the service-account login');
    if (code === 'account-locked' || res.status === 423) {
      throw pctErrors.auth(
        'the account is LOCKED after repeated failed sign-ins (PCT unlocks it after its lockout period, 15 minutes by ' +
          'default). Fix PCT_SVC_PASS before it is tried again.',
      );
    }
    if (code === 'mfa-required') {
      throw pctErrors.auth('PCT requires MFA for local sign-in (LOCAL_AUTH_REQUIRE_MFA), which a service account cannot do.');
    }
    if (code === 'disabled' || res.status === 403) throw pctErrors.auth('the account is disabled or expired in PCT.');
    throw pctErrors.auth('invalid email or password - PCT_SVC_USER must be the account\'s EMAIL.');
  }

  const raw = res.headers['set-cookie'];
  const setCookie: readonly string[] = Array.isArray(raw) ? (raw as string[]) : raw === undefined ? [] : [String(raw)];
  const found = extractSession(setCookie);
  if (found === null) {
    degraded = true;
    logger.error(
      { cookieCount: setCookie.length, expected: cfg.PCT_SESSION_COOKIE },
      'PCT login succeeded but set no session cookie by the expected name - check PCT_SESSION_COOKIE against PCT\'s SESSION_COOKIE_NAME',
    );
    throw pctErrors.auth('sign-in succeeded but PCT set no recognisable session cookie.');
  }

  const now = Date.now();
  cached = { cookie: `${found.name}=${found.value}`, obtainedAt: now, lastUsedAt: now };
  degraded = false;
  logger.info({ cookie: found.name }, 'PCT service-account login succeeded');
  return cached.cookie;
}

/** One login at a time: a burst of calls on a cold or expired session sends ONE POST. */
function sharedLogin(): Promise<string> {
  inFlightLogin ??= login().finally(() => {
    inFlightLogin = undefined;
  });
  return inFlightLogin;
}

async function currentCookie(): Promise<string> {
  const now = Date.now();
  if (
    cached !== undefined &&
    now - cached.lastUsedAt < IDLE_REFRESH_MS &&
    now - cached.obtainedAt < ABSOLUTE_REFRESH_MS
  ) {
    return cached.cookie;
  }
  cached = undefined;
  return sharedLogin();
}

/** After a 401: reuse a session another call already renewed, else log in once. */
async function renewAfter(staleCookie: string): Promise<string> {
  if (cached !== undefined && cached.cookie !== staleCookie) return cached.cookie;
  cached = undefined;
  return sharedLogin();
}

function forbidden(res: PctResponse<unknown>): Error {
  const { code } = problemOf(res.data);
  switch (code) {
    case 'password-change-required':
      return pctErrors.auth(
        'the account must change its password before PCT serves any data (must_change_password is set). Sign in ' +
          'to PCT once as the service account, change the password, and put the new one in the vault as PCT_SVC_PASS.',
      );
    case 'insufficient-role':
      return pctErrors.auth(`its PCT role is too low for ${res.pathname}; the connector needs role analyst.`);
    case 'scope-restricted':
    case 'scope-empty':
      return pctErrors.auth(`its PCT data scope does not cover ${res.pathname}; the connector needs a *,*,* scope.`);
    case 'page-not-permitted':
      return pctErrors.auth(
        `its job role / department lacks the PCT page grant ${res.pathname} needs (vendors routes need the "vendors" page).`,
      );
    default:
      return pctErrors.auth(`PCT answered 403 for ${res.pathname}.`);
  }
}

export interface PctCallRecord {
  pathname: string;
  status: number;
  durationMs: number;
}

/**
 * Authorized GET against PCT, with a single re-login on 401.
 *
 * There is no authorized POST, and there will not be one. See client.ts.
 */
export async function pctGet<T>(
  path: string,
  params: Record<string, string | number | undefined> = {},
  calls?: PctCallRecord[],
): Promise<T> {
  return pctFetchSemaphore.run(async () => {
    let cookie = await currentCookie();
    let res: PctResponse<T> = await pctRequest<T>('GET', path, { params, cookie });

    if (res.status === 401) {
      logger.warn({ pathname: res.pathname }, 'PCT returned 401 - signing in again once');
      cookie = await renewAfter(cookie);
      res = await pctRequest<T>('GET', path, { params, cookie });
      if (res.status === 401) {
        degraded = true;
        logger.error({ pathname: res.pathname }, 'PCT returned 401 after a fresh sign-in - AUTH_DEGRADED');
        throw pctErrors.auth('PCT answered 401 even after a fresh sign-in.');
      }
    }
    if (cached !== undefined && cached.cookie === cookie) cached.lastUsedAt = Date.now();

    calls?.push({ pathname: res.pathname, status: res.status, durationMs: res.durationMs });

    if (res.status === 403) throw forbidden(res as PctResponse<unknown>);
    if (res.status === 404) {
      const { code, detail } = problemOf(res.data);
      // problem+json not-found is PCT saying "no such thing" (an unknown vendor, no
      // published dataset). Anything else is Express's bare 404: the route is wrong.
      if (code === 'not-found') throw pctErrors.notFound(`PCT found nothing at ${res.pathname}: ${detail ?? 'not found'}.`);
      throw pctErrors.routeMissing(res.pathname, 404);
    }
    if (res.status === 400) {
      const { detail } = problemOf(res.data);
      throw invalidParams(`PCT rejected the request: ${detail ?? 'HTTP 400'}`);
    }
    if (res.status === 429) throw pctErrors.unavailable('PCT rate limit');
    if (res.status >= 400) throw pctErrors.unavailable(`HTTP ${res.status}`);

    return res.data;
  });
}

/** Exposed for tests: each encodes a fact read from the PCT source. */
export const pctSessionInternals = { extractSession, problemOf, IDLE_REFRESH_MS, ABSOLUTE_REFRESH_MS };
