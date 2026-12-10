/**
 * The PCT read-only guard.
 *
 * PCT's API is not read-only: POST /api/v1/pr/:prNo/followup is a viewer-level write that
 * can e-mail requesters, POST /auth/local/change-password would rotate the service
 * account, and several GETs have side effects (xlsx exports and the HTML snapshot write
 * audit rows; /coupa/sourcing/event/:id calls Coupa live and writes the result into PCT).
 * So this guard is stricter than the JPS one: a GET must match a route DECLARED in
 * adapters/pct/routes.ts, not merely sit under the API mount, and the only POST is the
 * login. The guard runs on the RESOLVED pathname.
 */
import { beforeAll, describe, expect, it } from 'vitest';

type Mods = {
  resolveTarget: typeof import('../src/adapters/pct/client.js')['resolveTarget'];
  pctConfigured: typeof import('../src/adapters/pct/client.js')['pctConfigured'];
  GatewayError: typeof import('../src/core/errors.js')['GatewayError'];
  GuardError: typeof import('../src/core/errors.js')['GuardError'];
  s: typeof import('../src/adapters/pct/session.js')['pctSessionInternals'];
};
let m: Mods;

beforeAll(async () => {
  process.env.PCT_BASE_URL = 'http://127.0.0.1:39991';
  process.env.PCT_SVC_USER = 'svc-mcp@example.com';
  process.env.PCT_SVC_PASS = 'not-a-real-password-0123';
  const client = await import('../src/adapters/pct/client.js');
  const errors = await import('../src/core/errors.js');
  const session = await import('../src/adapters/pct/session.js');
  m = {
    resolveTarget: client.resolveTarget,
    pctConfigured: client.pctConfigured,
    GatewayError: errors.GatewayError,
    GuardError: errors.GuardError,
    s: session.pctSessionInternals,
  };
});

describe('the PCT client cannot emit a write', () => {
  it('permits a GET on a declared read route', () => {
    for (const p of [
      '/api/v1/dataset/current',
      '/api/v1/kpi',
      '/api/v1/filters',
      '/api/v1/openitems/summary',
      '/api/v1/detail',
      '/api/v1/entity/vendors',
      '/api/v1/entity/vendor-otd',
      '/api/v1/entity/vendor/LN100234',
    ]) {
      expect(m.resolveTarget('GET', p).pathname).toBe(p);
    }
  });

  it('permits exactly one POST: the service-account login, outside the API mount', () => {
    expect(m.resolveTarget('POST', '/auth/local/login').pathname).toBe('/auth/local/login');
  });

  it('refuses a POST anywhere else - including the PCT endpoints that change or send something', () => {
    for (const path of [
      '/api/v1/pr/1000123/followup', // writes a follow-up status and may e-mail requesters
      '/auth/local/change-password', // would rotate the service account's own password
      '/auth/logout',
      '/api/v1/detail/lookup', // read-only in fact, but a POST is a POST
      '/api/v1/admin/recompute',
      '/api/v1/kpi',
    ]) {
      expect(() => m.resolveTarget('POST', path)).toThrow(m.GuardError);
    }
  });

  it('refuses a GET on an undeclared route, including the GETs that have side effects', () => {
    for (const path of [
      '/api/v1/detail/export.xlsx', // audit row + up to 150,000 rows
      '/api/v1/drill/abc/export.xlsx',
      '/api/v1/snapshot', // HTML attachment, audit row
      '/api/v1/coupa/sourcing/event/42', // calls Coupa live and WRITES the result
      '/api/v1/admin/rules',
      '/api/v1/admin/vendor-reminders',
      '/api/v1/me',
      '/auth/oidc/login', // stores PKCE state
      '/api/v1/entity/vendor', // the pattern needs its :code
      '/api/v1/entity/vendor/LN1/extra',
    ]) {
      expect(() => m.resolveTarget('GET', path)).toThrow(m.GuardError);
    }
  });

  it('refuses every method other than GET and POST', () => {
    for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      expect(() => m.resolveTarget(method as 'GET', '/api/v1/detail')).toThrow(m.GuardError);
    }
  });

  it('refuses traversal, encoded traversal, encoded slashes and backslashes', () => {
    for (const path of [
      '/api/v1/../admin/rules',
      '/api/v1/entity/vendor/..',
      '/api/v1/entity/vendor/%2e%2e',
      '/api/v1/entity/vendor/a%2fb',
      '/api/v1/entity/vendor/a\\b',
      '/api/v1/detail?x=1', // the query belongs in params, never in the path
    ]) {
      expect(() => m.resolveTarget('GET', path)).toThrow(m.GuardError);
    }
  });

  it('refuses an absolute URL or a protocol-relative path that would change host', () => {
    for (const path of ['//evil.example.com/api/v1/detail', 'http://evil.example.com/api/v1/detail']) {
      expect(() => m.resolveTarget('GET', path)).toThrow(m.GuardError);
    }
  });

  it('reports itself configured only when base url, user and password are all present', () => {
    expect(m.pctConfigured()).toBe(true);
  });
});

describe('the PCT session cookie, as PCT sets it', () => {
  it('takes pct_sid, and the __Host- form PCT uses when the cookie is Secure', () => {
    expect(m.s.extractSession(['pct_sid=abc123; Path=/; HttpOnly; SameSite=Lax'])).toEqual({ name: 'pct_sid', value: 'abc123' });
    expect(m.s.extractSession(['__Host-pct_sid=xyz; Path=/; Secure; HttpOnly'])).toEqual({
      name: '__Host-pct_sid',
      value: 'xyz',
    });
  });

  it('ignores every other cookie, and an empty value', () => {
    expect(m.s.extractSession(['other=1; Path=/', 'pct_sid=; Path=/'])).toBeNull();
    expect(m.s.extractSession([])).toBeNull();
  });

  it('refreshes before PCT would expire the session, rather than paying a 401 for it', () => {
    // PCT defaults: idle 60 min, absolute 12 h. Both margins sit inside them.
    expect(m.s.IDLE_REFRESH_MS).toBeLessThan(60 * 60 * 1000);
    expect(m.s.ABSOLUTE_REFRESH_MS).toBeLessThan(12 * 60 * 60 * 1000);
  });
});
