/**
 * PCT HTTP client - separate from the KLIP and JPS clients, by the same decision that
 * kept JPS separate (11 Sep 2026): the hardened paths are not refactored to serve a
 * third upstream.
 *
 * THE GUARD IS THE POINT, and it is stricter than the JPS one. PCT's API writes:
 * POST /api/v1/pr/:prNo/followup records a follow-up status and can e-mail the
 * requesters, POST /auth/local/change-password would rotate the service account, and
 * several GETs have side effects (exports, the HTML snapshot, a live Coupa fetch that is
 * stored). So:
 *   - GET may reach ONLY a route declared in routes.ts, matched segment by segment;
 *   - POST may reach ONLY /auth/local/login;
 *   - every other method is refused outright.
 *
 * Layers:
 *   (a) no write tool exists in the registry;
 *   (b) THIS FILE - the client can physically emit only the declared GETs plus the login;
 *   (c) the service account's role: `analyst` cannot reach PCT's admin, steward or
 *       manager endpoints. The follow-up POST is NOT stopped by (c) - it is viewer-level -
 *       which is why (b) matters here.
 *
 * The guard runs on the RESOLVED URL pathname, never the caller's string.
 */
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { cfg } from './../../core/config.js';
import { GatewayError, GuardError, capabilityUnavailable } from './../../core/errors.js';
import { logger } from './../../core/logger.js';
import { pctRoutes, PCT_LOGIN_PATH } from './routes.js';

export type PctMethod = 'GET' | 'POST';

export function pctConfigured(): boolean {
  return cfg.PCT_BASE_URL !== undefined && cfg.PCT_SVC_USER !== undefined && cfg.PCT_SVC_PASS !== undefined;
}

/** PCT-worded errors. The shared helpers say "KLIP"; a PCT failure must not. */
export const pctErrors = {
  notConfigured: (): GatewayError =>
    capabilityUnavailable(
      'Procurement Control Tower data',
      'The gateway has no PCT connection configured (PCT_BASE_URL, PCT_SVC_USER, PCT_SVC_PASS). This is a ' +
        'deployment gap, NOT a statement that the data does not exist - check the PCT application directly.',
    ),
  auth: (why: string): GatewayError =>
    new GatewayError('UPSTREAM_AUTH', `The PCT data source refused the gateway service account: ${why}`, {
      retryable: false,
      severity: 'high',
    }),
  unavailable: (why: string): GatewayError =>
    new GatewayError('UPSTREAM_UNAVAILABLE', `The PCT data source is not responding (${why}).`, { retryable: true }),
  routeMissing: (path: string, status: number): GatewayError =>
    new GatewayError(
      'UPSTREAM_ROUTE_MISSING',
      `PCT has no route at "${path}" (HTTP ${status}). This is a route-map error, not a credentials problem: correct ` +
        'src/adapters/pct/routes.ts, and check that PCT_BASE_URL is the origin PCT serves /api/v1 and /auth from.',
      { retryable: false, severity: 'high' },
    ),
  /** A full sentence: PCT's own not-found detail, or the tool's. */
  notFound: (message: string): GatewayError => new GatewayError('NOT_FOUND', message),
};

interface Target {
  base: URL;
  basePath: string;
}

let target: Target | undefined;

/**
 * Resolved lazily: PCT_* is optional, and resolving at import would crash a gateway that
 * has no PCT configured instead of simply not offering pct tools.
 *
 * A base URL given with a trailing /api/v1 (the natural mistake - every other upstream's
 * base includes its API mount) is reduced to the origin path, because the login lives at
 * /auth/local/login, outside the API mount.
 */
function resolveBase(): Target {
  if (target !== undefined) return target;
  if (cfg.PCT_BASE_URL === undefined) throw pctErrors.notConfigured();
  const base = new URL(cfg.PCT_BASE_URL);
  let basePath = base.pathname.replace(/\/+$/, '');
  if (/\/api(\/v1)?$/.test(basePath)) {
    logger.warn({ base: base.origin + basePath }, 'PCT_BASE_URL ends in /api or /api/v1 - using the path above it');
    basePath = basePath.replace(/\/api(\/v1)?$/, '');
  }
  target = { base, basePath };
  return target;
}

/** One path parameter: URL-safe characters only, so it cannot carry %2f, .. or a query. */
const PARAM_SEGMENT = /^[A-Za-z0-9_-]{1,40}$/;

function matchesDeclaredRoute(rest: string): boolean {
  const segments = rest.split('/');
  return Object.values(pctRoutes).some((route) => {
    const pattern = route.path.split('/');
    if (pattern.length !== segments.length) return false;
    return pattern.every((p, i) => {
      const s = segments[i] as string;
      return p.startsWith(':') ? PARAM_SEGMENT.test(s) : p === s;
    });
  });
}

export interface ResolvedTarget {
  url: string;
  pathname: string;
}

/**
 * Resolve a path (relative to the PCT origin) and assert it is permitted.
 */
export function resolveTarget(method: PctMethod, path: string): ResolvedTarget {
  const { base, basePath } = resolveBase();

  if (!path.startsWith('/') || path.startsWith('//')) throw new GuardError(method, path);
  // Encoded characters of any kind are refused, not decoded: a path parameter is
  // URL-safe by construction, so a % can only be an attempt to smuggle "/" or "..".
  if (/[\\%?#]/.test(path) || path.includes('..')) throw new GuardError(method, path);

  let resolved: URL;
  try {
    resolved = new URL(`${basePath}${path}`, base.origin);
  } catch {
    throw new GuardError(method, path);
  }
  if (resolved.origin !== base.origin) throw new GuardError(method, path);

  const pathname = resolved.pathname;
  if (!pathname.startsWith(`${basePath}/`)) throw new GuardError(method, path);
  const rest = pathname.slice(basePath.length);

  if (method === 'GET') {
    if (!matchesDeclaredRoute(rest)) throw new GuardError(method, path);
  } else if (method === 'POST') {
    if (rest !== PCT_LOGIN_PATH) throw new GuardError(method, path);
  } else {
    throw new GuardError(method as string, path);
  }

  return { url: resolved.toString(), pathname };
}

const http: AxiosInstance = axios.create({
  timeout: cfg.PCT_TIMEOUT_MS,
  // Never follow redirects: a 302 could move the request (and the cookie) elsewhere.
  maxRedirects: 0,
  validateStatus: undefined,
  headers: { Accept: 'application/json', 'User-Agent': 'energiup-mcp-gateway' },
  maxContentLength: 64 * 1024 * 1024,
  transitional: { clarifyTimeoutError: true },
} as never);

export interface PctRequestOptions {
  params?: Record<string, string | number | undefined>;
  body?: unknown;
  /** "name=value" of the PCT session cookie. */
  cookie?: string | undefined;
  /** GETs retry on timeout and 5xx; the login POST never does (PCT locks after 5 failures). */
  retries?: number;
}

export interface PctResponse<T = unknown> {
  status: number;
  data: T;
  durationMs: number;
  pathname: string;
  /** Lower-cased by axios. The PCT credential arrives ONLY in Set-Cookie. */
  headers: Record<string, unknown>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Issue a request to PCT: a declared GET, or the login POST.
 *
 * No Origin and no Sec-Fetch-Site header is ever sent. PCT's only CSRF defence is
 * sameOriginWrites(), which passes a request carrying neither - so the login works
 * without a CSRF token, and nothing here pretends to be a browser.
 */
export async function pctRequest<T = unknown>(
  method: PctMethod,
  path: string,
  opts: PctRequestOptions = {},
): Promise<PctResponse<T>> {
  const resolved = resolveTarget(method, path);
  const maxAttempts = method === 'GET' ? 1 + (opts.retries ?? 2) : 1;

  const headers: Record<string, string> = {};
  if (opts.cookie !== undefined) headers.Cookie = opts.cookie;
  if (method === 'POST') headers['Content-Type'] = 'application/json';

  const cleanParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    if (v !== undefined && v !== null && v !== '') cleanParams[k] = String(v);
  }

  let lastError = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const started = Date.now();
    let res: AxiosResponse<T>;
    try {
      res = await http.request<T>({
        method,
        url: resolved.url,
        params: cleanParams,
        ...(method === 'POST' ? { data: opts.body } : {}),
        headers,
        validateStatus: () => true,
      } as never);
    } catch (err) {
      const asError = err as { code?: string };
      lastError =
        asError.code === 'ETIMEDOUT' || asError.code === 'ECONNABORTED' ? 'timeout' : (asError.code ?? 'network error');
      logger.warn({ attempt, maxAttempts, reason: lastError, pathname: resolved.pathname }, 'PCT request failed');
      if (attempt < maxAttempts) {
        await sleep(200 * attempt + Math.floor(Math.random() * 150));
        continue;
      }
      throw pctErrors.unavailable(lastError);
    }

    const durationMs = Date.now() - started;
    if (res.status >= 500) {
      lastError = `upstream ${res.status}`;
      if (attempt < maxAttempts) {
        await sleep(200 * attempt + Math.floor(Math.random() * 150));
        continue;
      }
      throw pctErrors.unavailable(lastError);
    }
    return {
      status: res.status,
      data: res.data,
      durationMs,
      pathname: resolved.pathname,
      headers: (res.headers ?? {}) as Record<string, unknown>,
    };
  }
  throw pctErrors.unavailable(lastError);
}

export const pctGuardInternals = { resolveBase, matchesDeclaredRoute, PARAM_SEGMENT };
