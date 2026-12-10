/**
 * Fail-fast environment validation (SLMS convention; TSD Section 14).
 *
 * The process MUST refuse to start in production if any secret is missing or
 * left at a placeholder value. Review findings applied here:
 *  - "test" is a valid NODE_ENV (vitest sets it; the original skeleton threw on import).
 *  - KLIP_ENV is explicit so the result envelope cannot claim "production" while
 *    pointed at staging (review H7).
 *  - Placeholder detection covers every secret-bearing variable, not just one.
 *  - RATE_LIMIT_USER is parsed into numbers at boot rather than carried as a string.
 */
import { z } from 'zod';

// Note: in zod 4, .default() supplies the OUTPUT type, so the default must be
// declared on the string stage BEFORE .transform(), not after it.
const RateLimitSpec = z
  .string()
  .regex(/^\d+\/\d+s?$/, 'expected "<calls>/<seconds>" e.g. "30/300s"')
  .default('30/300s')
  .transform((raw) => {
    const [calls, window] = raw.replace(/s$/, '').split('/');
    return { calls: Number(calls), windowSeconds: Number(window) };
  });

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(8787),
  BIND_ADDRESS: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  /**
   * Opt-in human-readable logs. Deliberately NOT keyed on NODE_ENV: pino-pretty is a
   * devDependency, so a production image that tried to load it crash-looped at import.
   */
  LOG_PRETTY: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  /** Public origin of the gateway. Used for OAuth issuer, resource id and redirect validation. */
  PUBLIC_URL: z.string().url(),

  DATABASE_URL: z.string().min(10),
  /**
   * TLS to the database. The store is now a managed ApsaraDB instance reached over
   * the VPC rather than a container on the compose network, so the connection leaves
   * the host and must be encrypted.
   *
   *   verify-full - encrypt AND authenticate the server against DATABASE_CA_PATH.
   *                 The only setting that resists a man-in-the-middle; use it.
   *   require     - encrypt, but accept ANY certificate. Better than nothing, still
   *                 spoofable by anything that can occupy the network path.
   *   disable     - plaintext. Only for a container-local database.
   *
   * Relying on `?sslmode=` inside DATABASE_URL is deliberately avoided: how a driver
   * interprets it is subtle, and getting it silently wrong means an unencrypted
   * connection that looks fine.
   */
  DATABASE_SSL: z.enum(['disable', 'require', 'verify-full']).default('require'),
  /** PEM bundle for the database server's CA. Required when DATABASE_SSL=verify-full. */
  DATABASE_CA_PATH: z.string().optional(),
  /**
   * Deliberate, acknowledged acceptance of a PLAINTEXT link to a database on a
   * private address - for when the managed instance has TLS switched off and turning
   * it on needs a change window on a shared production server.
   *
   * Scoped narrowly on purpose: it does nothing for a public address, it is logged
   * loudly on every boot, and it exists so the decision is recorded in config rather
   * than made by editing the guard out. Remove it once TLS is enabled.
   */
  DATABASE_SSL_ACK_PLAINTEXT: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  /**
   * Which KLIP environment the adapter talks to. Surfaced in every tool result and
   * in the audit log so a staging answer can never claim to be production.
   */
  KLIP_ENV: z.enum(['staging', 'production']),
  KLIP_BASE_URL: z.string().url(),
  KLIP_SVC_USER: z.string().min(3),
  KLIP_SVC_PASS: z.string().min(12),
  KLIP_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

  /**
   * Jetty Planning System (JPS). ALL OPTIONAL, so a gateway with no JPS configured
   * boots exactly as before - the jetty adapter refuses at call time instead, which
   * keeps a missing integration from taking KLIP down with it.
   *
   * JETTY_PORT_ID is required in practice rather than in the schema: JPS scopes every
   * request to a port and a figure without one is meaningless. Staging has a single
   * port (BONTANG, id 1), which is also why port scoping could not be properly tested -
   * see src/adapters/jetty/routes.ts.
   */
  JETTY_ENV: z.enum(['staging', 'production']).optional(),
  JETTY_BASE_URL: z.string().url().optional(),
  JETTY_SVC_USER: z.string().min(1).optional(),
  JETTY_SVC_PASS: z.string().min(8).optional(),
  JETTY_PORT_ID: z.coerce.number().int().positive().optional(),
  JETTY_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),

  /**
   * DWS Hub DATA API - Sentinel's production-support results (not the Hub OIDC login,
   * which is HUB_*). ALL OPTIONAL, like JPS: unset means the dwshub_* family is not
   * advertised. DWSHUB_BASE_URL is the service API root, e.g.
   * https://hub.example.com/api/service/v1. The key is a read-only service key
   * (`hubsvc_...`) that the Hub accepts on those GET routes and nowhere else.
   */
  DWSHUB_ENV: z.enum(['staging', 'production']).optional(),
  DWSHUB_BASE_URL: z.string().url().optional(),
  DWSHUB_SERVICE_KEY: z.string().min(20).optional(),
  DWSHUB_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /**
   * DWS Hub CONTROL API - the one Hub setting the gateway may change: which Claude model the
   * Hub's Sentinel uses (Milo sets it when the Boss changes Sentinel's model). OPTIONAL: unset
   * means dwshub_set_sentinel_model is not advertised. The key is a separate control key
   * (`hubctl_...`, Hub HUB_SERVICE_CONTROL_KEYS), never the read key. The URL defaults to
   * DWSHUB_BASE_URL with /api/service/v1 replaced by /api/service/control/v1.
   */
  DWSHUB_CONTROL_KEY: z.string().min(20).optional(),
  DWSHUB_CONTROL_URL: z.string().url().optional(),

  /**
   * Procurement Control Tower (PCT). ALL OPTIONAL, like JPS: unset means the pct_* family
   * is not advertised and the gateway boots exactly as before.
   *
   * PCT_BASE_URL is the ORIGIN the PCT backend serves both /auth and /api/v1 from, e.g.
   * http://<pct-backend-host>:<port> - NOT .../api/v1. The login lives at /auth/local/login,
   * outside the API mount, which is why the base is the origin.
   *
   * PCT_SVC_USER is the service account's EMAIL: PCT's login handler takes `email`.
   * The account needs role analyst (viewer cannot read /detail, Open Items or Vendor 360),
   * a *,*,* data scope, and must_change_password cleared - see README.
   */
  PCT_ENV: z.enum(['staging', 'production']).optional(),
  PCT_BASE_URL: z.string().url().optional(),
  PCT_SVC_USER: z.string().email().optional(),
  PCT_SVC_PASS: z.string().min(16).optional(),
  PCT_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  PCT_FETCH_CONCURRENCY: z.coerce.number().int().positive().default(4),
  /** PCT's SESSION_COOKIE_NAME. `__Host-<name>` is accepted too (PCT adds it when Secure). */
  PCT_SESSION_COOKIE: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).default('pct_sid'),

  OAUTH_SIGNING_KEY_PATH: z.string().min(1),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
  AUTH_CODE_TTL_SECONDS: z.coerce.number().int().positive().default(60),

  RATE_LIMIT_USER: RateLimitSpec,

  /** Comma-separated browser origins permitted on /mcp when an Origin header is present. */
  ALLOWED_ORIGINS: z
    .string()
    .default('https://claude.ai,https://claude.com')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),

  /**
   * Lets an admin pre-register (`client:add`) a client that receives its code on
   * http://127.0.0.1:<port> - a local app such as Milo, RFC 8252. Dynamic
   * registration never accepts loopback, whatever this says.
   */
  ALLOW_LOOPBACK_REDIRECTS: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  /** Registered redirect URIs must live under one of these origins (T-8). */
  ALLOWED_REDIRECT_ORIGINS: z
    .string()
    .default('https://claude.ai,https://claude.com')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),

  // --- Downstream Hub OIDC (review H2) -------------------------------------
  // The Hub authenticates the human; the users table remains the pilot allowlist.
  // Only the issuer plus client credentials are needed - every endpoint is read
  // from the Hub's own /.well-known/openid-configuration document.
  HUB_ISSUER: z.string().url().optional(),
  HUB_CLIENT_ID: z.string().min(1).optional(),
  /**
   * DWS Hub is a PUBLIC client: token_endpoint_auth_methods_supported is ["none"]
   * and no client secret exists. Leave this unset for the Hub. It is kept only so a
   * future confidential provider can be pointed at without code changes.
   */
  HUB_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Explicit discovery URL. DWS Hub serves OIDC under /api/sso, so the document is at
   *   https://<hub-host>/api/sso/.well-known/openid-configuration
   * which is NOT the RFC 8414 path derived from the issuer. When unset we fall back to
   * the standard <issuer>/.well-known/openid-configuration.
   */
  HUB_DISCOVERY_URL: z.string().url().optional(),
  /**
   * DWS Hub advertises only openid, profile and email. Requesting an unsupported
   * scope such as `groups` is at best ignored and at worst an invalid_scope error.
   */
  HUB_SCOPES: z.string().default('openid email profile'),
  /** Claim carrying the work email, if the Hub does not use `email`. */
  HUB_EMAIL_CLAIM: z.string().default('email'),
  /** Optional: require this value in the Hub's groups claim before admitting a user. */
  HUB_REQUIRED_GROUP: z.string().optional(),
  HUB_GROUPS_CLAIM: z.string().default('groups'),
  /**
   * Override how client credentials are presented at the Hub's token endpoint.
   * Normally read from `token_endpoint_auth_methods_supported` in discovery; set
   * this only when the Hub's metadata is incomplete or wrong. A mismatch shows up
   * as a 401 from the token endpoint that otherwise reads like bad credentials.
   */
  HUB_TOKEN_AUTH_METHOD: z.enum(['client_secret_basic', 'client_secret_post', 'none']).optional(),
  /**
   * How the token request body is encoded. DWS Hub requires JSON and answers
   * `unsupported_grant_type` to a form-encoded body - the opposite of nearly every
   * OAuth example. Defaults to JSON, with a one-shot fallback to form on that exact
   * error so a differently configured provider still works.
   */
  HUB_TOKEN_BODY: z.enum(['json', 'form']).default('json'),
  /** How long a Hub round trip may take before its state row expires. */
  /**
   * Require the Hub to echo our `nonce` back in the ID token.
   *
   * OIDC Core 3.1.3.7 step 11 says that if a nonce was SENT, one MUST come back - so
   * the default is true and a provider that drops it is non-conformant. Some homegrown
   * SSO implementations accept the parameter and never store it.
   *
   * Setting this false accepts an ABSENT nonce and nothing else: a nonce that comes
   * back with the WRONG value stays fatal either way, because that is not a missing
   * feature but a signal that the token belongs to a different sign-in. The residual
   * protection is real - this is the authorization CODE flow, so the token arrives over
   * the back channel from the token endpoint rather than through the browser, PKCE S256
   * binds the code to this client, and `state` is single-use and checked separately.
   */
  HUB_REQUIRE_NONCE: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false' && v !== '0'),

  HUB_STATE_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  /**
   * Acknowledge a plaintext http:// Downstream Hub.
   *
   * The Hub is the thing that decides WHO a user is, so the link to it carries the
   * same weight as the database link. Over http the jwks_uri fetch is the sharp edge:
   * substitute the key set and ID tokens for arbitrary users can be forged, which
   * turns signature verification into theatre. The authorization code and PKCE
   * verifier also cross the wire in clear - and PKCE defends against an intercepted
   * code, not against an observer who sees the verifier alongside it.
   *
   * Permitted for a staging pilot on an internal network, refused outright once
   * KLIP_ENV=production. Logged loudly on every boot either way.
   */
  HUB_ACK_PLAINTEXT: z
    .string()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  /**
   * The local password path, kept for exactly one break-glass account so the
   * connector can still be authorized when the Hub is down or misconfigured.
   * Set false once the Hub path is proven, to shrink the attack surface.
   */
  BREAK_GLASS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  /** Optional per-tool row cap overrides, as JSON. Defaults live in the tool definitions. */
  TOOL_ROW_CAPS_JSON: z.string().optional(),

  /** Bounded page walker (TSD Section 7.3). PAGE_SIZE must be <= KLIP's accepted limit. */
  KLIP_MAX_PAGES: z.coerce.number().int().positive().default(10),
  KLIP_PAGE_SIZE: z.coerce.number().int().positive().default(100),
  KLIP_FETCH_CONCURRENCY: z.coerce.number().int().positive().default(4),

  /** Short-lived read cache. 0 disables it. Cached results report their real as_of. */
  CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(60),
  /**
   * klip_outstanding_breakdown asks KLIP once per plant/incoterm cell (up to 160 calls), so
   * its result is kept longer than other tools'. Outstanding moves with SAP imports, not by
   * the minute. CACHE_TTL_SECONDS=0 still disables it.
   */
  KLIP_BREAKDOWN_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(300),
});

export type Config = z.infer<typeof Env> & {
  /** RFC 8707 canonical resource identifier for this MCP server (review B4). */
  resourceIdentifier: string;
  /** OAuth issuer identifier. */
  issuer: string;
  isProduction: boolean;
  /** True when Hub OIDC is fully configured, making it the primary login path. */
  hubEnabled: boolean;
  /** Where the Hub returns the browser after authentication. */
  hubRedirectUri: string;
  /** Resolved discovery URL: explicit if given, else the RFC 8414 derived path. */
  hubDiscoveryUrl: string | undefined;
};

const PLACEHOLDERS = ['changeme', 'change-me', 'your-secret', 'yoursecret', 'example', 'placeholder', 'todo', 'xxxx', 'secret123'];
const WEAK_VALUES = ['password', 'postgres', 'admin', 'secret', 'test', '12345678'];
const SECRET_KEYS = ['KLIP_SVC_PASS', 'DATABASE_URL'] as const;
/**
 * Secrets for OPTIONAL integrations: checked for weakness only when present.
 *
 * Putting JETTY_SVC_PASS in SECRET_KEYS made an unset value read as "empty" and exited
 * at boot - so adding an optional integration would have stopped every existing
 * production gateway from starting, before it even reached the Hub TLS check. An
 * integration nobody has configured must not be able to take the gateway down.
 */
const OPTIONAL_SECRET_KEYS = ['JETTY_SVC_PASS', 'DWSHUB_SERVICE_KEY', 'DWSHUB_CONTROL_KEY', 'PCT_SVC_PASS'] as const;

function assertNoPlaceholderSecrets(cfg: z.infer<typeof Env>): void {
  if (cfg.NODE_ENV !== 'production') return;
  const problems: string[] = [];
  for (const key of SECRET_KEYS) {
    const value = String(cfg[key] ?? '');
    const lower = value.toLowerCase();
    if (value.trim() === '') problems.push(`${key} is empty`);
    else if (PLACEHOLDERS.some((p) => lower.includes(p))) problems.push(`${key} contains a placeholder value`);
    else if (WEAK_VALUES.includes(lower)) problems.push(`${key} is a well-known weak value`);
  }
  // Present-or-absent, never "empty": absence means the integration is not configured.
  for (const key of OPTIONAL_SECRET_KEYS) {
    const raw = cfg[key];
    if (raw === undefined) continue;
    const lower = String(raw).toLowerCase();
    if (String(raw).trim() === '') problems.push(`${key} is set but empty`);
    else if (PLACEHOLDERS.some((p) => lower.includes(p))) problems.push(`${key} contains a placeholder value`);
    else if (WEAK_VALUES.includes(lower)) problems.push(`${key} is a well-known weak value`);
  }
  if (problems.length > 0) {
    // Never echo the value itself - only the variable name (S5).
    console.error(`FATAL: refusing to boot in production:\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
}

/**
 * PCT over plaintext http: WARNED, not refused.
 *
 * Unlike the Hub, PCT production itself is served over http today (it runs as
 * NODE_ENV=staging until it has TLS), so refusing would make the integration impossible
 * rather than safer. The service password and session cookie still cross the VPC in the
 * clear, which is said on every boot so it is a recorded decision, not an accident.
 */
function warnPctPlaintext(cfg: z.infer<typeof Env>): void {
  if (cfg.PCT_BASE_URL === undefined) return;
  const parsed = new URL(cfg.PCT_BASE_URL);
  if (parsed.protocol !== 'http:' || ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) return;
  console.warn(
    `WARNING: PCT_BASE_URL is plaintext http (${parsed.origin}); the PCT service-account password and ` +
      'session cookie cross the network in the clear. Keep the path VPC-internal and move to https when PCT has TLS.',
  );
}

/**
 * The DWS Hub data API carries a bearer service key on every request, so a plaintext
 * link would hand that key to anyone on the path. Refused in production; tolerated with a
 * warning elsewhere, and only ever on a network path (loopback is fine).
 */
function assertDwsHubTls(cfg: z.infer<typeof Env>): void {
  const urls: Array<[string, string | undefined, string]> = [
    ['DWSHUB_BASE_URL', cfg.DWSHUB_BASE_URL, 'service key'],
    ['DWSHUB_CONTROL_URL', cfg.DWSHUB_CONTROL_URL, 'control key'],
  ];
  for (const [name, value, what] of urls) {
    if (value === undefined) continue;
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' || ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) continue;
    const line = `${name} is plaintext http (${parsed.origin}); the ${what} would cross the network in the clear.`;
    if (cfg.KLIP_ENV === 'production') {
      console.error(`FATAL: ${line} Serve the Hub API over https.`);
      process.exit(1);
    }
    console.warn(`WARNING: ${line} Acceptable on staging only.`);
  }
}

/**
 * The Downstream Hub link must be TLS for the same reason the database link must be:
 * it carries authentication material, and the gateway trusts what comes back from it.
 */
function assertHubTls(cfg: z.infer<typeof Env>): void {
  if (cfg.HUB_ISSUER === undefined) return;

  const urls = [cfg.HUB_ISSUER, cfg.HUB_DISCOVERY_URL].filter((u): u is string => u !== undefined);
  const plaintext = urls.filter((u) => {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:') return false;
    // Loopback is not a network path anyone can occupy.
    return !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  });
  if (plaintext.length === 0) return;

  const detail = [
    `  Affected: ${plaintext.join(', ')}`,
    '  Over plaintext the jwks_uri fetch can be substituted, letting an attacker on that',
    '  network path forge an ID token for ANY user - the pilot allowlist is then the only',
    '  thing standing between them and the connector. The authorization code and PKCE',
    '  verifier are also exposed together, which defeats PKCE.',
  ].join('\n');

  if (cfg.KLIP_ENV === 'production') {
    console.error(
      [
        'FATAL: Downstream Hub is configured over plaintext http, and KLIP_ENV=production.',
        detail,
        '  There is no acknowledged-plaintext path in production. Serve the Hub over https',
        '  and update HUB_ISSUER and HUB_DISCOVERY_URL.',
      ].join('\n'),
    );
    process.exit(1);
  }

  if (!cfg.HUB_ACK_PLAINTEXT) {
    console.error(
      [
        'FATAL: Downstream Hub is configured over plaintext http.',
        detail,
        '  Fix: serve the Hub over https. If it cannot be yet and the Hub is internal-only,',
        '  accept this deliberately for staging with HUB_ACK_PLAINTEXT=true - it is logged',
        '  on every boot and will refuse to start under KLIP_ENV=production.',
      ].join('\n'),
    );
    process.exit(1);
  }

  console.warn(
    [
      'WARNING: PLAINTEXT Downstream Hub connection, explicitly acknowledged.',
      detail,
      '  Accepted only because this is a staging pilot on an internal network.',
      '  This MUST be resolved before Stage 7 - production will refuse to start.',
    ].join('\n'),
  );
}

function assertDatabaseTls(cfg: z.infer<typeof Env>): void {
  if (cfg.DATABASE_SSL === 'verify-full' && cfg.DATABASE_CA_PATH === undefined) {
    console.error('FATAL: DATABASE_SSL=verify-full requires DATABASE_CA_PATH (the database CA bundle).');
    process.exit(1);
  }
  // A plaintext connection to something that is not local is a real exposure, not a
  // preference: OAuth tokens and the whole audit trail cross that link.
  const local = /@(db|localhost|127\.0\.0\.1)[:/]/.test(cfg.DATABASE_URL);
  // RFC 1918 - a VPC-internal address. Narrower exposure than the public internet,
  // but still a network path other hosts in the VPC sit on.
  const privateHost = /@(10\.|127\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(cfg.DATABASE_URL);

  if (cfg.DATABASE_SSL === 'disable' && !local) {
    if (privateHost && cfg.DATABASE_SSL_ACK_PLAINTEXT) {
      console.warn(
        [
          'WARNING: PLAINTEXT database connection, explicitly acknowledged.',
          '  OAuth token hashes and the entire audit trail - user identities, tool',
          '  parameters - cross the VPC unencrypted. Any host able to occupy that',
          '  network path can read them.',
          '  Accepted only because the address is private and TLS is pending a change',
          '  window. Enable TLS on the instance, then remove DATABASE_SSL_ACK_PLAINTEXT.',
        ].join('\n'),
      );
    } else {
      console.error(
        [
          'FATAL: DATABASE_SSL=disable, but DATABASE_URL points at a remote host.',
          '  Refusing to send OAuth tokens and audit records over an unencrypted link.',
          '  Fix: enable TLS on the database, then set DATABASE_SSL=require (later verify-full).',
          privateHost
            ? '  If TLS cannot be enabled yet and the host is VPC-internal, this can be accepted' +
              '\n  deliberately with DATABASE_SSL_ACK_PLAINTEXT=true - it is logged on every boot.'
            : '  The host is not a private address, so there is no acknowledged-plaintext path.',
        ].join('\n'),
      );
      process.exit(1);
    }
  }

  if (cfg.NODE_ENV === 'production' && cfg.DATABASE_SSL === 'require') {
    console.warn(
      'WARNING: DATABASE_SSL=require encrypts but does NOT verify the database server certificate. ' +
        'Set DATABASE_SSL=verify-full with DATABASE_CA_PATH once you have the provider CA bundle.',
    );
  }
}

function assertEnvironmentCoherence(cfg: z.infer<typeof Env>): void {
  // A production build pointed at a staging URL (or vice versa) is the H7 failure mode.
  const base = cfg.KLIP_BASE_URL.toLowerCase();
  const looksStaging = /staging|stg|uat|dev|localhost|127\.0\.0\.1/.test(base);
  if (cfg.KLIP_ENV === 'production' && looksStaging) {
    console.error(`FATAL: KLIP_ENV=production but KLIP_BASE_URL looks like a non-production host: ${cfg.KLIP_BASE_URL}`);
    process.exit(1);
  }
  if (cfg.NODE_ENV === 'production' && cfg.PUBLIC_URL.startsWith('http://')) {
    console.error('FATAL: PUBLIC_URL must be https in production (S3).');
    process.exit(1);
  }

  // There are two Downstream Hub instances (a testing DWS Hub and production), so
  // the identity provider and the data source can be paired wrongly. Serving
  // PRODUCTION KLIP data to people authenticated by a TEST identity provider is the
  // dangerous direction: anyone who can create a test-Hub account would reach real
  // commercial data. That is fatal. The reverse is only confusing, so it warns.
  if (cfg.HUB_ISSUER !== undefined) {
    const hub = cfg.HUB_ISSUER.toLowerCase();
    const hubLooksNonProduction = /test|testing|staging|stg|uat|dev|sandbox|localhost|127\.0\.0\.1/.test(hub);

    if (cfg.KLIP_ENV === 'production' && hubLooksNonProduction) {
      console.error(
        `FATAL: KLIP_ENV=production but HUB_ISSUER looks like a non-production identity provider ` +
          `(${cfg.HUB_ISSUER}).\n` +
          '  Production KLIP data must not be released to users authenticated by a test Hub.\n' +
          '  Point HUB_ISSUER at the production Downstream Hub, with its own client registration.',
      );
      process.exit(1);
    }
    if (cfg.KLIP_ENV === 'staging' && !hubLooksNonProduction) {
      console.warn(
        `WARNING: KLIP_ENV=staging but HUB_ISSUER (${cfg.HUB_ISSUER}) looks like the PRODUCTION Hub. ` +
          'Staging work should normally use the testing Downstream Hub so real accounts are not ' +
          'consented against a staging connector.',
      );
    }
  }
}

function load(): Config {
  const parsed = Env.safeParse(process.env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    console.error(`FATAL: invalid environment configuration:\n${detail}`);
    process.exit(1);
  }
  const cfg = parsed.data;
  assertNoPlaceholderSecrets(cfg);
  assertDatabaseTls(cfg);
  assertHubTls(cfg);
  assertDwsHubTls(cfg);
  warnPctPlaintext(cfg);
  assertEnvironmentCoherence(cfg);

  const publicUrl = cfg.PUBLIC_URL.replace(/\/+$/, '');
  // A secret is NOT part of this: DWS Hub is a public client using PKCE.
  const hubEnabled = cfg.HUB_ISSUER !== undefined && cfg.HUB_CLIENT_ID !== undefined;

  if (!hubEnabled && !cfg.BREAK_GLASS_ENABLED) {
    console.error(
      'FATAL: no login path is available. Hub OIDC is not configured (needs HUB_ISSUER and ' +
        'HUB_CLIENT_ID) and BREAK_GLASS_ENABLED is false, so nobody could authorize the connector.',
    );
    process.exit(1);
  }
  if (!hubEnabled && cfg.NODE_ENV === 'production') {
    console.warn(
      'WARNING: production is running on the break-glass password path only. Configure HUB_ISSUER ' +
        'and HUB_CLIENT_ID so pilot users authenticate through Downstream Hub.',
    );
  }

  return {
    ...cfg,
    PUBLIC_URL: publicUrl,
    issuer: publicUrl,
    resourceIdentifier: `${publicUrl}/mcp`,
    isProduction: cfg.NODE_ENV === 'production',
    hubEnabled,
    hubRedirectUri: `${publicUrl}/authorize/hub/callback`,
    hubDiscoveryUrl:
      cfg.HUB_DISCOVERY_URL ??
      (cfg.HUB_ISSUER === undefined
        ? undefined
        : `${cfg.HUB_ISSUER.replace(/\/+$/, '')}/.well-known/openid-configuration`),
  };
}

export const cfg: Config = load();

/** Human-readable provenance string for the result envelope (review H7). */
export function sourceLabel(): string {
  return `KLIP ${cfg.KLIP_ENV} via read-only service account`;
}
