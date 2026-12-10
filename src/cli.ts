/**
 * Admin CLI.
 *
 * Run inside the container, which is where node and node_modules live:
 *   docker compose exec -T gateway node dist/cli.js <command>
 *
 * That invocation matters: the runbook's `cd /opt/mcp && node cli.js` cannot work,
 * because the host installs Docker only and never Node (review B6). The kill-switch
 * drill must time the command that actually exists.
 *
 * Commands:
 *   user:add <email> [name]        add a pilot user who signs in via Downstream Hub
 *   user:add-break-glass <email>   provision the single local emergency account
 *   user:clear-break-glass <email> demote it back to an ordinary Hub pilot user
 *   user:grant-admin <email>       let them manage the pilot list at /admin
 *   user:revoke-admin <email>      take that back
 *   hub:check                      verify Hub OIDC discovery and print the redirect_uri
 *   user:disable <email>           disable and revoke every token they hold
 *   user:enable <email>            re-enable
 *   user:password <email>          set a new password
 *   user:list                      list accounts and their state
 *   client:add <name> <uri,...>    pre-register an OAuth client (manual connector path)
 *   client:list                    list OAuth clients, live sessions and last sign-in
 *   client:disable <client_id>     refuse new sign-ins and revoke its refresh tokens
 *   client:enable <client_id>      re-enable
 *   tokens:revoke-all              KILL SWITCH (S8): invalidate every issued token
 *   audit:export --from --to       CSV/JSONL export for IT Security (S4 / U5)
 *   audit:summary [--days N]       per-tool usage, error and truncation rates
 *   routes:verify                  probe KLIP and report the Appendix A gaps
 *   routes:verify-fields           check every MAPPED field against a live row
 *   jetty:verify                   the same probe for the Jetty Planning System
 *   pct:verify                     sign in to PCT and probe every declared pct route
 */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createWriteStream } from 'node:fs';
import { cfg } from './core/config.js';
import { closePool, query } from './core/db.js';
import { runMigrations } from './core/migrate.js';
import * as users from './auth/users.js';
import { disableClient, enableClient, listClients, preRegister } from './auth/clients.js';
import * as hub from './auth/hub.js';
import { revokeAll, revokeUser } from './auth/tokens.js';
import * as audit from './core/audit.js';
import { routes, verificationGaps, type RouteContract } from './adapters/klip/routes.js';
import { jettyRoutes, type JettyRoute } from './adapters/jetty/routes.js';
import { jettyGet } from './adapters/jetty/session.js';
import { jettyConfigured } from './adapters/jetty/client.js';
import { pctConfigured } from './adapters/pct/client.js';
import { pctGet } from './adapters/pct/session.js';
import { pctRoutes } from './adapters/pct/routes.js';
import { fields } from './adapters/klip/fields.js';
import { authorizedGet } from './adapters/klip/session.js';
import { extractRows, TOTAL_PAGES_ALTERNATES } from './adapters/klip/paginate.js';

const MIN_PASSWORD_LENGTH = 12;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Walk a dotted path. Local to the CLI so the probe can look where extractRows
 *  declines to - see the single-object case in routes:verify-fields. */
function dig(body: unknown, path: string): unknown {
  let cursor: unknown = body;
  for (const segment of path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

/**
 * Queue of lines read from a non-TTY stdin.
 *
 * `docker compose exec -T` allocates no TTY - which is exactly how the runbook
 * invokes this CLI - so an interactive-only prompt would never return. When stdin
 * is not a terminal we read plain lines instead, which also makes the commands
 * scriptable.
 */
let pipedLines: string[] | undefined;

async function readPipedLines(): Promise<string[]> {
  if (pipedLines !== undefined) return pipedLines;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  pipedLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
  return pipedLines;
}

/** Read a secret without echoing it to the terminal. */
async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const lines = await readPipedLines();
    const next = lines.shift();
    if (next === undefined) throw new Error(`expected a value for "${label.trim()}" on stdin`);
    return next;
  }

  const muted = new Writable({
    write(_chunk, _enc, done) {
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  process.stdout.write(label);
  return new Promise((resolve) => {
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function promptNewPassword(): Promise<string> {
  const first = await promptSecret('New password: ');
  if (first.length < MIN_PASSWORD_LENGTH) throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  const second = await promptSecret('Confirm password: ');
  if (first !== second) throw new Error('passwords do not match');
  return first;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

const PILOT_CAP = 15;

/**
 * Add a pilot user who authenticates through Downstream Hub. No password: the Hub
 * proves who they are, and this entry is the ALLOWLIST that admits them.
 */
async function cmdUserAdd(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:add <email> [display name]');
  if (await users.findByEmail(email)) throw new Error(`user already exists: ${email}`);

  const active = await users.countActivePilots();
  if (active >= PILOT_CAP) {
    throw new Error(
      `the pilot cap of ${PILOT_CAP} active users is already reached (PRD Section 16). ` +
        'Disable someone first, or raise the cap deliberately.',
    );
  }

  const user = await users.addHubUser(email, args[1]);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'pilot_user_added',
    detail: { email: user.email, auth_source: 'hub' },
  });
  out(`added ${user.email} to the pilot list (signs in through Downstream Hub)`);
  out(`${active + 1} of ${PILOT_CAP} pilot places used.`);
  if (!cfg.hubEnabled) {
    out('NOTE: Hub OIDC is not configured yet, so this user cannot sign in until HUB_ISSUER,');
    out('      HUB_CLIENT_ID and HUB_CLIENT_SECRET are set.');
  }
}

/**
 * Provision the single break-glass local account. Only for use when the Hub is
 * down or misconfigured; every sign-in through it is audited at high severity.
 */
async function cmdBreakGlassAdd(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:add-break-glass <email> [display name]');
  const password = await promptNewPassword();
  const user = await users.addBreakGlassUser(email, password, args[1]);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'break_glass_account_provisioned',
    detail: { email: user.email, auth_source: 'local', severity: 'high' },
  });
  out(`provisioned break-glass account ${user.email} (must change password at first use)`);
  out('This is the ONLY account that can sign in without Downstream Hub. Treat the password');
  out('as an emergency credential: store it in the vault, not in a password manager shared by the team.');
}

async function cmdClearBreakGlass(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:clear-break-glass <email>');
  await users.clearBreakGlass(email);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'break_glass_cleared',
    detail: { email: email.trim().toLowerCase(), severity: 'high' },
  });
  out(`${email.trim().toLowerCase()} is no longer a break-glass account: its local password is REMOVED`);
  out('and it authenticates through Downstream Hub only. Run user:enable if it is currently disabled.');
}

async function cmdUserDisable(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:disable <email>');
  const row = await users.findByEmail(email);
  if (row === undefined) throw new Error(`no such user: ${email}`);
  await users.disable(email);
  await revokeUser(row.id, 'user disabled via CLI');
  await audit.write({
    event: 'token_revoked',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'user_disabled',
    detail: { email: row.email },
  });
  out(`disabled ${row.email} and revoked their tokens`);
}

async function cmdUserEnable(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:enable <email>');
  await users.enable(email);
  out(`enabled ${email}`);
}

async function cmdUserPassword(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:password <email>');
  if ((await users.findByEmail(email)) === undefined) throw new Error(`no such user: ${email}`);
  const password = await promptNewPassword();
  await users.setPassword(email, password);
  out(`password updated for ${email}`);
}

async function cmdUserList(): Promise<void> {
  const rows = await users.list();
  if (rows.length === 0) {
    out('no users yet - add a pilot user with: user:add <email>');
    return;
  }
  out('EMAIL                                    SIGN-IN      STATE      HUB LINKED  ADMIN');
  for (const r of rows) {
    const state =
      r.disabled_at !== null
        ? 'disabled'
        : r.locked_until !== null && r.locked_until.getTime() > Date.now()
          ? 'locked'
          : 'active';
    const source = r.is_break_glass ? 'break-glass' : r.auth_source;
    out(
      `${r.email.padEnd(40)} ${source.padEnd(12)} ${state.padEnd(10)} ` +
        `${(r.hub_subject !== null ? 'yes' : r.auth_source === 'hub' ? 'not yet' : '-').padEnd(11)} ` +
        `${r.is_admin ? 'yes' : '-'}`,
    );
  }
  const active = await users.countActivePilots();
  out(`\n${active} of ${PILOT_CAP} pilot places used (PRD Section 16).`);
  out(`Hub OIDC: ${cfg.hubEnabled ? `configured (${cfg.HUB_ISSUER ?? ''})` : 'NOT configured'}`);
  out(`Break-glass password path: ${cfg.BREAK_GLASS_ENABLED ? 'enabled' : 'disabled'}`);
  const admins = rows.filter((r) => r.is_admin).map((r) => r.email);
  out(
    admins.length > 0
      ? `Pilot-list admins (/admin): ${admins.join(', ')}`
      : 'Pilot-list admins (/admin): NONE - the UI is unreachable until one is granted here.',
  );
}

/**
 * Grant or revoke the right to manage the pilot list from the web UI.
 *
 * This lives in the CLI and nowhere else ON PURPOSE. /admin can add pilot users, but it
 * cannot make anyone an administrator - so the first admin, and every later one, needs
 * shell access to the host. A page on the public internet that can promote its own
 * callers is a self-service door, and this host is scanned for exactly that.
 */
async function cmdGrantAdmin(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:grant-admin <email>');
  await users.setAdmin(email, true);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'admin_granted',
    detail: { email: email.trim().toLowerCase(), severity: 'high' },
  });
  out(`${email.trim().toLowerCase()} can now manage the pilot list at ${cfg.PUBLIC_URL}/admin`);
  out('They must also be on the pilot list itself - being an admin does not imply being a user.');
}

async function cmdRevokeAdmin(args: string[]): Promise<void> {
  const email = args[0];
  if (email === undefined) throw new Error('usage: user:revoke-admin <email>');
  await users.setAdmin(email, false);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'admin_revoked',
    detail: { email: email.trim().toLowerCase(), severity: 'high' },
  });
  out(`${email.trim().toLowerCase()} can no longer manage the pilot list. Any open admin session stops`);
  out('working on its next request - the flag is re-read from the database every time.');
}

/** Verify the Hub is reachable and its metadata is coherent, before pilot users try. */
async function cmdHubCheck(): Promise<void> {
  if (!cfg.hubEnabled) {
    out('Hub OIDC is NOT configured. Set HUB_ISSUER, HUB_CLIENT_ID and HUB_CLIENT_SECRET.');
    return;
  }
  // Make the pairing explicit: two Hub instances exist, and the gateway must be
  // registered separately in each, with its own client id.
  const hubLooksNonProduction = /test|testing|staging|stg|uat|dev|sandbox|localhost|127\.0\.0\.1/.test(
    (cfg.HUB_ISSUER ?? '').toLowerCase(),
  );
  out(`pairing:       KLIP ${cfg.KLIP_ENV}  <->  Hub ${hubLooksNonProduction ? 'testing' : 'production'}`);
  if (cfg.KLIP_ENV === 'production' && hubLooksNonProduction) {
    out('  MISMATCH: production data behind a test identity provider. The gateway refuses to boot like this.');
  }
  out('');
  out(`issuer:        ${cfg.HUB_ISSUER ?? ''}`);
  out(`discovery:     ${cfg.hubDiscoveryUrl ?? ''}`);
  out(`client_id:     ${cfg.HUB_CLIENT_ID ?? ''}`);
  out(`client type:   ${cfg.HUB_CLIENT_SECRET === undefined ? 'public (PKCE, no secret)' : 'confidential (secret set)'}`);
  out(`redirect_uri:  ${cfg.hubRedirectUri}   <-- register this with the Hub`);
  out('               (the MCP GATEWAY has its own Hub client; do not reuse KLIP’s)');
  out(`scopes:        ${cfg.HUB_SCOPES}`);
  out(`email claim:   ${cfg.HUB_EMAIL_CLAIM}`);
  out(`group gate:    ${cfg.HUB_REQUIRED_GROUP ?? '(none)'}`);
  out('');
  const result = await hub.probe();
  if (!result.ok) {
    out(`DISCOVERY FAILED: ${result.detail}`);
    return;
  }
  const meta = await hub.metadata();
  out('discovery OK');
  out(`  authorization_endpoint: ${meta.authorization_endpoint}`);
  out(`  token_endpoint:         ${meta.token_endpoint}`);
  out(`  jwks_uri:               ${meta.jwks_uri}`);
  const methods = meta.code_challenge_methods_supported;
  if (methods !== undefined && !methods.includes('S256')) {
    out(`  WARNING: the Hub does not advertise S256 PKCE (advertises: ${methods.join(', ')})`);
  }

  // A wrong token-endpoint auth method presents as "bad credentials", so show which
  // one will be used and where it came from.
  const authMethods = meta.token_endpoint_auth_methods_supported;
  out(`  token auth advertised:  ${authMethods === undefined ? '(not advertised)' : authMethods.join(', ')}`);
  out(
    `  token auth to be used:  ${hub.tokenAuthMethod(meta)}` +
      (cfg.HUB_TOKEN_AUTH_METHOD === undefined ? ' (from discovery)' : ' (HUB_TOKEN_AUTH_METHOD override)'),
  );
  // DWS Hub needs a JSON body and answers unsupported_grant_type to form encoding.
  out(`  token body encoding:    ${cfg.HUB_TOKEN_BODY} (falls back to the other on unsupported_grant_type)`);

  const scopes = cfg.HUB_SCOPES.split(/\s+/).filter(Boolean);
  const advertisedScopes = (meta as unknown as { scopes_supported?: string[] }).scopes_supported;
  if (advertisedScopes !== undefined) {
    const unsupported = scopes.filter((sc) => !advertisedScopes.includes(sc));
    out(`  scopes advertised:      ${advertisedScopes.join(', ')}`);
    if (unsupported.length > 0) {
      out(`  WARNING: requesting scope(s) the Hub does not advertise: ${unsupported.join(', ')}`);
      if (unsupported.includes('groups')) {
        out('           DWS Hub does not issue a groups claim, so HUB_REQUIRED_GROUP cannot work.');
      }
    }
  }
  if (cfg.HUB_REQUIRED_GROUP !== undefined && advertisedScopes?.includes('groups') !== true) {
    out(`  WARNING: HUB_REQUIRED_GROUP=${cfg.HUB_REQUIRED_GROUP} would refuse EVERY user on this Hub.`);
  }
}

async function cmdClientAdd(args: string[]): Promise<void> {
  const name = args[0];
  const uris = args[1];
  if (name === undefined || uris === undefined) {
    throw new Error('usage: client:add "<client name>" <https://redirect,https://redirect2> [--secret]');
  }
  const withSecret = args.includes('--secret');
  const result = await preRegister(name, uris.split(',').map((u) => u.trim()), withSecret);
  out(`client_id:     ${result.clientId}`);
  if (result.clientSecret !== undefined) out(`client_secret: ${result.clientSecret}   <-- shown once, store it now`);
  out('\nEnter these under "Advanced settings" when adding the custom connector.');
}

async function cmdClientList(): Promise<void> {
  const rows = await listClients();
  if (rows.length === 0) {
    out('no clients yet - register one with: client:add "<name>" <redirect_uri>');
    return;
  }
  out('CLIENT_ID                             NAME                          STATE     SECRET  SESSIONS  LAST SIGN-IN');
  for (const r of rows) {
    out(
      `${r.client_id.padEnd(37)} ${r.client_name.slice(0, 29).padEnd(29)} ` +
        `${(r.disabled_at !== null ? 'disabled' : 'active').padEnd(9)} ${(r.has_secret ? 'yes' : '-').padEnd(7)} ` +
        `${String(r.live_sessions).padEnd(9)} ${r.last_sign_in !== null ? r.last_sign_in.toISOString().slice(0, 16).replace('T', ' ') : '-'}`,
    );
    out(`  redirect: ${r.redirect_uris.join(', ')}`);
  }
}

async function cmdClientDisable(args: string[]): Promise<void> {
  const clientId = args[0];
  if (clientId === undefined) throw new Error('usage: client:disable <client_id>   (see client:list)');
  const res = await disableClient(clientId);
  if (res === undefined) throw new Error(`no enabled client with id ${clientId} (see client:list)`);
  await audit.write({
    event: 'token_revoked',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'client_disabled',
    detail: { client_id: clientId, client_name: res.name, refresh_tokens: res.revoked },
  });
  out(`disabled "${res.name}" and revoked ${res.revoked} refresh token(s).`);
  out(`Access tokens it already holds stop working within ${Math.round(cfg.ACCESS_TOKEN_TTL_SECONDS / 60)} min.`);
  out('To cut those off at once as well, use tokens:revoke-all (signs EVERY client out).');
}

async function cmdClientEnable(args: string[]): Promise<void> {
  const clientId = args[0];
  if (clientId === undefined) throw new Error('usage: client:enable <client_id>');
  const res = await enableClient(clientId);
  if (res === undefined) throw new Error(`no disabled client with id ${clientId} (see client:list)`);
  await audit.write({
    event: 'admin_action',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'client_enabled',
    detail: { client_id: clientId, client_name: res.name },
  });
  out(`enabled "${res.name}". Its users sign in again.`);
}

/** S8 kill switch. */
async function cmdRevokeAll(args: string[]): Promise<void> {
  const reason = flag(args, 'reason') ?? 'kill switch';
  const started = Date.now();
  const result = await revokeAll(reason);
  await audit.write({
    event: 'token_revoked',
    ctx: { requestId: audit.newRequestId(), userId: 'cli' },
    outcome: 'revoke_all',
    detail: { reason, refresh_tokens: result.refreshTokens, severity: 'high' },
  });
  out(`revoked ${result.refreshTokens} refresh token(s) and invalidated every access token issued so far.`);
  out(`took ${Date.now() - started} ms. Now stop the service:  docker compose stop gateway`);
}

interface AuditRow {
  ts: Date;
  request_id: string;
  user_id: string;
  client_ip: string | null;
  event: string;
  tool: string | null;
  params: unknown;
  klip_calls: unknown;
  row_count: number | null;
  latency_ms: number | null;
  outcome: string | null;
  detail: unknown;
}

/** S4 monthly export / U5 review export. */
async function cmdAuditExport(args: string[]): Promise<void> {
  const from = flag(args, 'from');
  const to = flag(args, 'to');
  if (from === undefined || to === undefined) {
    throw new Error('usage: audit:export --from 2026-08-01 --to 2026-09-01 [--format csv|jsonl] [--out FILE]');
  }
  const format = (flag(args, 'format') ?? 'csv').toLowerCase();
  const outPath = flag(args, 'out');
  const started = Date.now();

  const rows = await query<AuditRow>(
    `SELECT ts, request_id, user_id, client_ip, event, tool, params, klip_calls,
            row_count, latency_ms, outcome, detail
       FROM audit_events
      WHERE ts >= $1::timestamptz AND ts < $2::timestamptz
      ORDER BY ts`,
    [from, to],
  );

  const sink = outPath === undefined ? process.stdout : createWriteStream(outPath, { mode: 0o600 });
  const columns: Array<keyof AuditRow> = [
    'ts', 'request_id', 'user_id', 'client_ip', 'event', 'tool',
    'params', 'klip_calls', 'row_count', 'latency_ms', 'outcome', 'detail',
  ];

  if (format === 'jsonl') {
    for (const row of rows) sink.write(`${JSON.stringify(row)}\n`);
  } else {
    sink.write(`${columns.join(',')}\n`);
    for (const row of rows) sink.write(`${columns.map((c) => csvCell(row[c])).join(',')}\n`);
  }
  if (outPath !== undefined) (sink as ReturnType<typeof createWriteStream>).end();

  process.stderr.write(`exported ${rows.length} rows in ${Date.now() - started} ms (U5 target: < 60000 ms)\n`);
}

async function cmdAuditSummary(args: string[]): Promise<void> {
  const days = Number(flag(args, 'days') ?? 7);
  const rows = await query<{ tool: string | null; calls: string; errors: string; truncated: string; p95_ms: number | null }>(
    `SELECT tool,
            count(*)::text AS calls,
            count(*) FILTER (WHERE outcome <> 'OK')::text AS errors,
            count(*) FILTER (WHERE (detail->>'truncated') = 'true')::text AS truncated,
            percentile_disc(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95_ms
       FROM audit_events
      WHERE event = 'tool_outcome' AND ts > now() - ($1 || ' days')::INTERVAL
      GROUP BY tool
      ORDER BY count(*) DESC`,
    [String(days)],
  );

  out(`Tool usage over the last ${days} day(s):\n`);
  out('TOOL                          CALLS  ERRORS  TRUNCATED  P95 ms');
  for (const r of rows) {
    out(
      `${(r.tool ?? '(none)').padEnd(28)} ${r.calls.padStart(6)} ${r.errors.padStart(7)} ` +
        `${r.truncated.padStart(10)} ${String(r.p95_ms ?? '-').padStart(7)}`,
    );
  }

  const perUser = await query<{ user_id: string; calls: string }>(
    `SELECT user_id, count(*)::text AS calls
       FROM audit_events
      WHERE event = 'tool_request' AND ts > now() - ($1 || ' days')::INTERVAL
      GROUP BY user_id ORDER BY count(*) DESC LIMIT 20`,
    [String(days)],
  );
  out(`\nActive users: ${perUser.length}  (M3 target: at least 60% of provisioned pilot users weekly)`);
  for (const u of perUser) out(`  ${u.user_id.padEnd(40)} ${u.calls.padStart(6)} calls`);

  const guards = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM audit_events
      WHERE event = 'guard_block' AND ts > now() - ($1 || ' days')::INTERVAL`,
    [String(days)],
  );
  out(`\nGUARD_BLOCK events: ${guards[0]?.n ?? '0'}  (M5: must be 0; any occurrence pages the owner)`);
}

/**
 * Probe KLIP staging and report what Appendix A still needs.
 * Turns the blocking manual gate into a repeatable check (review H5).
 */
async function cmdRoutesVerify(): Promise<void> {
  out(`Probing ${cfg.KLIP_BASE_URL} (KLIP_ENV=${cfg.KLIP_ENV})\n`);

  for (const [name, route] of Object.entries(routes as Record<string, RouteContract>)) {
    if (name === 'login' || route.path.includes(':')) {
      out(`${name.padEnd(18)} SKIP  (${route.path} - verify by hand)`);
      continue;
    }
    try {
      const params: Record<string, string | number> = {};
      if (route.params.limit !== undefined) params[route.params.limit] = 1;
      if (route.params.page !== undefined) params[route.params.page] = 1;

      const body = await authorizedGet<unknown>(route.path, params);
      if (body === undefined) {
        out(`${name.padEnd(18)} 404   ${route.path}  <-- path is wrong, fix routes.ts`);
        continue;
      }
      const rows = extractRows<Record<string, unknown>>(body, route.rowsPath);
      const pagesShape = TOTAL_PAGES_ALTERNATES.find((p) => {
        let cursor: unknown = body;
        for (const seg of p.split('.')) {
          if (cursor === null || typeof cursor !== 'object') return false;
          cursor = (cursor as Record<string, unknown>)[seg];
        }
        return typeof cursor === 'number';
      });
      const sampleKeys = rows[0] === undefined ? [] : Object.keys(rows[0]).slice(0, 12);
      out(`${name.padEnd(18)} OK    rows=${rows.length} totalPages@${pagesShape ?? 'NOT FOUND'}`);
      if (sampleKeys.length > 0) out(`${' '.repeat(18)}       fields: ${sampleKeys.join(', ')}`);
    } catch (err) {
      out(`${name.padEnd(18)} FAIL  ${(err as Error).message}`);
    }
  }

  const maxLimitHint =
    'Also determine each endpoint\'s maximum accepted `limit` by hand (try 100, 500, 1000 and compare the row ' +
    'count returned). A silent clamp is what turns one page into ten and breaks the latency target.';
  out(`\n${maxLimitHint}`);

  const gaps = verificationGaps();
  out(`\nAppendix A gaps still open: ${gaps.length}`);
  for (const gap of gaps) out(`  - ${gap.route}: ${gap.reason}`);
  if (gaps.length > 0) {
    out('\nRecord the verified values in src/adapters/klip/routes.ts and src/adapters/klip/fields.ts,');
    out('set verified: true per route and enums.verified = true. Production startup is gated on this.');
  }
}

/** Route -> the fields.ts map the tools read for it. Order matters: `contracts`
 *  runs before `contractById` so the list endpoint can lend it a real id. */
const FIELD_MAPS: Array<[string, keyof typeof fields]> = [
  ['contracts', 'contract'],
  ['contractById', 'contract'],
  ['shipments', 'shipment'],
  ['trucking', 'trucking'],
  ['quality', 'quality'],
  ['payments', 'payment'],
  ['oilLoss', 'oilLoss'],
  ['shippingPerformance', 'shippingPerformance'],
  ['sapImports', 'sapImport'],
];

/**
 * Deep verification: does every field the tools actually READ exist in this
 * environment's payload?
 *
 * `routes:verify` proves a path resolves and prints twelve key names. That catches a
 * 404 and almost nothing else - shippingPerformance maps forty fields, so it can be
 * wrong in thirty-nine of them and still report OK. Appendix A asks whether the route
 * CONTRACT holds, and a contract is the field map, not the status code.
 *
 * Three things routes:verify cannot do, all of them needed before a flag is flipped:
 *   - contractById has a :id segment, so it needs an id borrowed from the list
 *   - the late-performance endpoints return a summary OBJECT, so extractRows finds
 *     nothing and reports "rows=0" whether the contract holds or not
 *   - the enum sets are values, not shapes, and have to be sampled
 */
async function cmdRoutesVerifyFields(): Promise<void> {
  out(`Deep-probing ${cfg.KLIP_BASE_URL} (KLIP_ENV=${cfg.KLIP_ENV})\n`);
  const all = routes as Record<string, RouteContract>;
  const sampleIds: string[] = [];

  const SCAN = 50;
  /**
   * A detail endpoint returns ONE row per id, so probing it once cannot tell an absent
   * field from a null one - the same trap the 50-row scan exists to avoid, and it does
   * not go away just because the route only ever yields a single record. Ten different
   * contracts is a sample; one is an anecdote.
   */
  const DETAIL_SAMPLE = 10;

  for (const [name, mapKey] of FIELD_MAPS) {
    const route = all[name];
    if (route === undefined) continue;
    const map = fields[mapKey] as unknown as Record<string, string[]>;

    const path = route.path;
    const params: Record<string, string | number> = {};
    if (route.params.limit !== undefined) params[route.params.limit] = SCAN;
    if (route.params.page !== undefined) params[route.params.page] = 1;

    const isDetail = path.includes(':');
    const probeIds: Array<string | undefined> = isDetail ? sampleIds.slice(0, DETAIL_SAMPLE) : [undefined];
    if (isDetail && probeIds.length === 0) {
      out(`${name.padEnd(22)} SKIP  (no sample ids available from /contracts)`);
      continue;
    }

    const scanned: Array<Record<string, unknown>> = [];
    let aborted = false;

    for (const id of probeIds) {
      const probePath = id === undefined ? path : path.replace(/:\w+/, encodeURIComponent(id));
      try {
        const body = await authorizedGet<unknown>(probePath, params);
        if (body === undefined) {
          out(`${name.padEnd(22)} 404   ${probePath}  <-- path is wrong, fix routes.ts`);
          aborted = true;
          break;
        }
        let rows = extractRows<Record<string, unknown>>(body, route.rowsPath);
        if (rows.length === 0) {
          // extractRows yields ARRAYS only. A detail endpoint returns a single object at
          // the same declared path - /contracts/:id puts it at data.contract - so zero
          // rows there means "not an array", not "not found". Probe-only: production
          // pagination is untouched, because there a non-array IS the wrong shape.
          const at = dig(body, route.rowsPath);
          if (at !== null && typeof at === 'object' && !Array.isArray(at)) {
            rows = [at as Record<string, unknown>];
          }
        }
        if (rows.length === 0) {
          const top = body === null || typeof body !== 'object' ? String(body) : Object.keys(body).join(', ');
          const data = (body as Record<string, unknown>)['data'];
          const inner =
            data === null || data === undefined || typeof data !== 'object'
              ? String(data)
              : Array.isArray(data)
                ? `array(${data.length})`
                : Object.keys(data).slice(0, 20).join(', ');
          out(`${name.padEnd(22)} EMPTY at rowsPath='${route.rowsPath}' - body keys: ${top} | data: ${inner}`);
          aborted = true;
          break;
        }
        for (const r of rows.slice(0, SCAN)) scanned.push(r);
        if (!isDetail) break;
      } catch (err) {
        out(`${name.padEnd(22)} FAIL  ${(err as Error).message}`);
        aborted = true;
        break;
      }
    }
    if (aborted || scanned.length === 0) continue;

    const union = new Set<string>();
    for (const r of scanned) for (const k of Object.keys(r)) union.add(k);

    const absent: string[] = [];
    const sparse: Array<[string, number]> = [];
    let always = 0;
    for (const [logical, alts] of Object.entries(map)) {
      const hits = scanned.filter((r) => alts.some((a) => a in r)).length;
      if (hits === scanned.length) always += 1;
      else if (hits === 0) absent.push(logical);
      else sparse.push([logical, hits]);
    }

    const total = Object.keys(map).length;
    out(
      `${name.padEnd(22)} ${scanned.length} rows${isDetail ? ` (${probeIds.length} ids)` : ''}` +
        ` | ${always}/${total} always present` +
        `${absent.length > 0 ? ` | ${absent.length} ABSENT` : ''}` +
        `${sparse.length > 0 ? ` | ${sparse.length} sparse` : ''}`,
    );
    // ABSENT means no alternate appeared on ANY scanned row - a real mapping defect.
    // SPARSE means the field exists and is omitted when null, which is a fact about the
    // data rather than a bug in the map. Conflating the two is how a working field map
    // gets "fixed" into a broken one.
    for (const f of absent) out(`${' '.repeat(22)}   ABSENT ${f} -> tried: ${(map[f] ?? []).join(', ')}`);
    for (const [f, n] of sparse) out(`${' '.repeat(22)}   sparse ${f} present on ${n}/${scanned.length} rows`);
    if (absent.length > 0) {
      out(`${' '.repeat(22)}   keys actually present (${union.size}): ${[...union].sort().join(', ')}`);
    }

    if (name === 'contracts') {
      for (const r of scanned) {
        const id = r['id'] ?? r['contract_id'];
        if (id !== undefined && sampleIds.length < DETAIL_SAMPLE) sampleIds.push(String(id));
      }
    }
  }

  // The late-performance pair returns a summary object rather than rows, so report
  // its SHAPE. Probed with and without the scope gate, because an unscoped call
  // returning nothing is a filter behaviour, not a broken route.
  out('');
  for (const name of ['latePerformanceData', 'latePerformanceSummary']) {
    const route = all[name];
    if (route === undefined) continue;
    for (const scope of [undefined, 'filtered']) {
      const params: Record<string, string | number> = {};
      if (scope !== undefined && route.params.scope !== undefined) params[route.params.scope] = scope;
      try {
        const body = await authorizedGet<Record<string, unknown>>(route.path, params);
        const at = body === undefined ? undefined : body['data'];
        const shape =
          at === undefined || at === null
            ? String(at)
            : Array.isArray(at)
              ? `array(${at.length})`
              : Object.keys(at as object).slice(0, 16).join(', ');
        out(`${name.padEnd(22)} scope=${scope ?? '(none)'} -> data: ${shape}`);
      } catch (err) {
        out(`${name.padEnd(22)} scope=${scope ?? '(none)'} FAIL ${(err as Error).message}`);
      }
    }
  }

  // Enum sets. A sample proves what EXISTS, never the full domain - so the row count
  // is printed beside the values and belongs in the note that records them.
  out('');
  try {
    const route = all['contracts'];
    if (route !== undefined) {
      const params: Record<string, string | number> = {};
      if (route.params.limit !== undefined) params[route.params.limit] = 200;
      if (route.params.page !== undefined) params[route.params.page] = 1;
      const body = await authorizedGet<unknown>(route.path, params);
      const rows = extractRows<Record<string, unknown>>(body, route.rowsPath);
      out(`enum sample over ${rows.length} contract rows:`);
      for (const key of ['status', 'incoterm', 'transport_mode', 'currency', 'unit', 'contract_type']) {
        const seen = [
          ...new Set(rows.map((r) => r[key]).filter((v): v is string => typeof v === 'string' && v !== '')),
        ].sort();
        out(`  ${key.padEnd(16)} ${seen.length > 0 ? seen.join(', ') : '(none seen)'}`);
      }
    }
  } catch (err) {
    out(`enum sample FAIL ${(err as Error).message}`);
  }

  // Shipments and trucking carry their own status vocabularies in data.summary, which
  // is where the tools read the bucket counts from.
  for (const name of ['shipments', 'trucking']) {
    const route = all[name];
    if (route === undefined) continue;
    try {
      const params: Record<string, string | number> = {};
      if (route.params.limit !== undefined) params[route.params.limit] = 1;
      const body = await authorizedGet<Record<string, unknown>>(route.path, params);
      const data = body?.['data'] as Record<string, unknown> | undefined;
      const summary = data?.['summary'];
      const keys =
        summary === undefined || summary === null || typeof summary !== 'object'
          ? '(no data.summary)'
          : Object.keys(summary).join(', ');
      out(`  ${name.padEnd(16)} data.summary: ${keys}`);
    } catch (err) {
      out(`  ${name.padEnd(16)} FAIL ${(err as Error).message}`);
    }
  }
}

/**
 * Fields jetty_at_berth reads off every row.
 *
 * Duplicated from the handler's AtBerthRow rather than derived, because the handler
 * reads them by property access and there is no map to introspect. The duplication is
 * the point of the command: if JPS production drops or renames one, this says so, and
 * the tool would otherwise report a silent null - which for a milestone timestamp reads
 * as "the event did not happen".
 */
const AT_BERTH_FIELDS = [
  'id', 'vesselName', 'jettyName', 'purpose', 'status', 'jettyOperationCode', 'referenceNumber',
  'commodityDisplay', 'cargoSiQty', 'cargoSiMetricCode', 'completionPercent', 'eta', 'ta', 'etb',
  'tbAt', 'norTenderedAt', 'norAcceptedAt', 'demurrageLiabilityFromAt', 'estimatedCompletionTime',
  'operationsCompletedAt', 'exceptionStatus',
] as const;

/**
 * Probe the Jetty Planning System the way routes:verify-fields probes KLIP.
 *
 * JPS had no equivalent gate, which is a gap rather than a decision: its route map was
 * measured against STAGING on 11 Sep 2026, and moving the connector to production
 * reuses those contracts against a different deployment with no check at all. Switching
 * KLIP over found a field map that matched nothing and reported every payment as unpaid
 * without erroring once. There is no reason JPS is immune to the same thing.
 */
async function cmdJettyVerify(): Promise<void> {
  if (!jettyConfigured()) {
    out('JPS is not configured: set JETTY_BASE_URL, JETTY_SVC_USER, JETTY_SVC_PASS and JETTY_PORT_ID.');
    return;
  }
  out(`Probing ${cfg.JETTY_BASE_URL ?? ''} (JETTY_ENV=${cfg.JETTY_ENV ?? `unset, falling back to ${cfg.KLIP_ENV}`})`);
  out(`Port scope: x-port-id ${String(cfg.JETTY_PORT_ID ?? '(unset)')}\n`);

  const all = jettyRoutes as unknown as Record<string, JettyRoute>;
  let atBerthRows: Array<Record<string, unknown>> = [];

  for (const [name, route] of Object.entries(all)) {
    // /tank-gauging/latest takes the port as a QUERY parameter and 400s without it,
    // unlike every other route, which reads the x-port-id header.
    const params: Record<string, string | number | undefined> = {};
    if (route.params.portId !== undefined) params[route.params.portId] = cfg.JETTY_PORT_ID ?? 1;
    // The dashboard routes 200 with {error: "start_date and end_date are required"}
    // when called bare. Probing them without dates proves nothing except that the
    // prober forgot the dates - it read as four broken endpoints on the first run.
    if (route.params.startDate !== undefined && route.params.endDate !== undefined) {
      const today = new Date();
      const weekAgo = new Date(today.getTime() - 7 * 86_400_000);
      params[route.params.startDate] = weekAgo.toISOString().slice(0, 10);
      params[route.params.endDate] = today.toISOString().slice(0, 10);
    }

    const started = Date.now();
    try {
      const body = await jettyGet<unknown>(route.path, params);
      const ms = Date.now() - started;

      let rows: Array<Record<string, unknown>> = [];
      let shape: string;
      // Name the keys rather than count them. "object{1 keys}" and "NO ARRAY AT
      // 'summaries'" are both dead ends: they say the contract is wrong and not one
      // word about what the right one would be, which costs a whole extra round trip
      // against a system you may only be able to reach from one machine.
      const describeKeys = (v: unknown): string => {
        if (v === null || v === undefined) return String(v);
        if (Array.isArray(v)) return `array(${v.length})`;
        if (typeof v !== 'object') return typeof v;
        const keys = Object.keys(v);
        const shown = keys.slice(0, 12).map((k) => {
          const inner = (v as Record<string, unknown>)[k];
          if (Array.isArray(inner)) return `${k}[${inner.length}]`;
          if (inner === null) return `${k}:null`;
          // Show the VALUE for scalars. A body reported as {error} names a problem and
          // withholds it; the message is the whole content of that response.
          if (typeof inner === 'string') return `${k}:${JSON.stringify(inner.slice(0, 80))}`;
          if (typeof inner !== 'object') return `${k}:${String(inner)}`;
          return `${k}{${Object.keys(inner).slice(0, 6).join(',')}}`;
        });
        return `{${shown.join(', ')}${keys.length > 12 ? ', …' : ''}}`;
      };

      if (route.rowsPath === null) {
        shape = describeKeys(body);
      } else if (route.rowsPath === '') {
        rows = Array.isArray(body) ? (body as Array<Record<string, unknown>>) : [];
        shape = Array.isArray(body) ? `array(${rows.length})` : `NOT AN ARRAY - got ${describeKeys(body)}`;
      } else {
        const at = (body as Record<string, unknown> | null)?.[route.rowsPath];
        if (route.keyedById === true && !Array.isArray(at) && at !== null && typeof at === 'object') {
          // Declared keyed, and keyed is what arrived. Counting the null values matters:
          // a null there means JPS holds no reading for that id, which the tool reports
          // as "no figure" rather than as a zero.
          const entries = Object.entries(at as Record<string, unknown>);
          const empty = entries.filter(([, v]) => v === null).length;
          rows = entries.filter(([, v]) => v !== null).map(([, v]) => v as Record<string, unknown>);
          out(
            `${name.padEnd(22)} OK    ${String(ms).padStart(5)} ms  ` +
              `${route.rowsPath}{${entries.length} keyed${empty > 0 ? `, ${empty} null` : ''}}`,
          );
          continue;
        }
        rows = Array.isArray(at) ? (at as Array<Record<string, unknown>>) : [];
        shape = Array.isArray(at)
          ? `${route.rowsPath}(${rows.length})`
          // Describe what that key actually HOLDS. "the array is not there" and "the
          // array is now keyed by id" call for different fixes, and the first message
          // cannot tell them apart.
          : `NO ARRAY AT '${route.rowsPath}' - that key holds ${describeKeys(at)}`;
      }

      // Drift in the wrong direction is worth naming: staging timings are recorded on
      // each route so a production endpoint that is an order of magnitude slower shows
      // up here rather than as a timeout in someone's chat.
      const slow = ms > route.observedMs * 4 && ms > 1000 ? `  <-- ${String(route.observedMs)} ms on staging` : '';
      out(`${name.padEnd(22)} OK    ${String(ms).padStart(5)} ms  ${shape}${slow}`);
      if (name === 'atBerth') atBerthRows = rows;
    } catch (err) {
      out(`${name.padEnd(22)} FAIL  ${(err as Error).message}`);
    }
  }

  out('');
  if (atBerthRows.length === 0) {
    out('jetty_at_berth: no vessels alongside, so its field map is UNPROVEN against this environment.');
    out('Re-run when a vessel is at a berth - an empty board proves the route, never the row.');
  } else {
    const absent: string[] = [];
    const sparse: Array<[string, number]> = [];
    for (const field of AT_BERTH_FIELDS) {
      const hits = atBerthRows.filter((r) => field in r).length;
      if (hits === 0) absent.push(field);
      else if (hits < atBerthRows.length) sparse.push([field, hits]);
    }
    out(`jetty_at_berth fields over ${atBerthRows.length} row(s): ${AT_BERTH_FIELDS.length - absent.length}/${AT_BERTH_FIELDS.length} present`);
    for (const f of absent) out(`  ABSENT ${f} - jetty_at_berth would report null, which reads as "did not happen"`);
    for (const [f, n] of sparse) out(`  sparse ${f} on ${n}/${atBerthRows.length} rows (omitted when null)`);
    if (absent.length === 0 && sparse.length === 0) out('  every field present on every row');
    const keys = new Set<string>();
    for (const r of atBerthRows) for (const k of Object.keys(r)) keys.add(k);
    out(`  row carries ${keys.size} keys in total`);
  }

  out('');
  out('Record the date in src/adapters/jetty/routes.ts (verifiedOn) once this reads clean against');
  out('production. Unlike KLIP there is no boot gate on it, so nothing else will remind you.');
}

/**
 * Probe the Procurement Control Tower: sign in as the service account and GET each
 * declared route once, reporting status, time and top-level keys.
 *
 * The PCT route map was READ FROM SOURCE, not probed (10 Dec 2026). Run this against
 * staging before pointing anyone at the pct_* tools, and against production after the
 * service account exists there. A 403 names the missing grant (role analyst, scope
 * *,*,*, the "vendors" page, or a password change still pending).
 */
async function cmdPctVerify(): Promise<void> {
  if (!pctConfigured()) {
    out('PCT is not configured: set PCT_BASE_URL, PCT_SVC_USER and PCT_SVC_PASS.');
    return;
  }
  out(`Probing ${cfg.PCT_BASE_URL ?? ''} (PCT_ENV=${cfg.PCT_ENV ?? `unset, falling back to ${cfg.KLIP_ENV}`})\n`);
  let vendorCode: string | undefined;
  let failures = 0;
  for (const [name, route] of Object.entries(pctRoutes)) {
    let path: string = route.path;
    const params: Record<string, string | number | undefined> = {};
    if (name === 'vendor') {
      if (vendorCode === undefined) {
        out(`  SKIP ${name.padEnd(17)} no vendor code from /entity/vendors to open`);
        continue;
      }
      path = path.replace(':code', vendorCode);
    }
    if (name === 'detail' || name === 'vendors' || name === 'vendorOtd') params.limit = 1;
    if (name === 'kpi') params.ids = 'total_po_amount';
    const started = Date.now();
    try {
      const body = await pctGet<Record<string, unknown>>(path, params);
      if (name === 'vendors') {
        const rows = (body.rows ?? []) as Array<{ vendorCode?: string }>;
        vendorCode = rows[0]?.vendorCode;
      }
      const keys = body !== null && typeof body === 'object' ? Object.keys(body).slice(0, 12).join(', ') : typeof body;
      out(`  OK   ${name.padEnd(17)} ${String(Date.now() - started).padStart(5)} ms  {${keys}}`);
    } catch (err) {
      failures += 1;
      out(`  FAIL ${name.padEnd(17)} ${(err as Error).message}`);
    }
  }
  out('');
  out(failures === 0 ? 'Every declared PCT route answered.' : `${failures} route(s) failed - see above.`);
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  'user:add': cmdUserAdd,
  'user:add-break-glass': cmdBreakGlassAdd,
  'user:clear-break-glass': cmdClearBreakGlass,
  'user:grant-admin': cmdGrantAdmin,
  'user:revoke-admin': cmdRevokeAdmin,
  'user:disable': cmdUserDisable,
  'user:enable': cmdUserEnable,
  'user:password': cmdUserPassword,
  'user:list': async () => cmdUserList(),
  'client:add': cmdClientAdd,
  'client:list': async () => cmdClientList(),
  'client:disable': cmdClientDisable,
  'client:enable': cmdClientEnable,
  'tokens:revoke-all': cmdRevokeAll,
  'audit:export': cmdAuditExport,
  'audit:summary': cmdAuditSummary,
  'routes:verify': async () => cmdRoutesVerify(),
  'jetty:verify': async () => cmdJettyVerify(),
  'pct:verify': async () => cmdPctVerify(),
  'routes:verify-fields': async () => cmdRoutesVerifyFields(),
  'hub:check': async () => cmdHubCheck(),
  migrate: async () => {
    const applied = await runMigrations();
    out(`applied ${applied.length} migration file(s)`);
  },
};

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  if (command === undefined || command === 'help' || command === '--help') {
    out('MCP Gateway admin CLI\n');
    out('  docker compose exec -T gateway node dist/cli.js <command> [args]\n');
    for (const name of Object.keys(COMMANDS)) out(`  ${name}`);
    return;
  }

  const handler = COMMANDS[command];
  if (handler === undefined) throw new Error(`unknown command: ${command} (try "help")`);
  await handler(args);
}

main()
  .then(async () => {
    await closePool();
    process.exit(0);
  })
  .catch(async (err: Error) => {
    process.stderr.write(`error: ${err.message}\n`);
    await closePool().catch(() => undefined);
    process.exit(1);
  });
