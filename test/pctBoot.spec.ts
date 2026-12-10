/**
 * The PCT connection is optional and must never stop a gateway from booting when it is
 * absent - the rule JETTY_SVC_PASS once broke (see hubTls.spec.ts). Once configured, a
 * placeholder or short password is refused. config.ts calls process.exit(1), so these
 * run it in a child process.
 *
 * Plaintext http is WARNED, not refused: PCT production itself is served over http today.
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function boot(env: Record<string, string>): { status: number; output: string } {
  const base: Record<string, string> = {
    ...process.env,
    NODE_ENV: 'production',
    PUBLIC_URL: 'https://mcp-gw.example.com',
    KLIP_ENV: 'production',
    KLIP_BASE_URL: 'http://10.0.0.10:5001/api',
    KLIP_SVC_USER: 'svc-mcp@example.com',
    KLIP_SVC_PASS: 'a-long-enough-password',
    OAUTH_SIGNING_KEY_PATH: 'secrets/oauth_signing.pem',
    DATABASE_URL: 'postgres://u:p@pgm-abc.pgsql.ap-southeast-5.rds.aliyuncs.com:5432/db?sslmode=verify-full',
    HUB_ISSUER: 'https://dwshub.example.com',
    HUB_CLIENT_ID: 'mcp-gw',
    ...env,
  };
  // An inherited PCT_* would make the "no PCT" case meaningless.
  for (const k of Object.keys(base)) if (k.startsWith('PCT_') && !(k in env)) delete base[k];
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import('./src/core/config.ts').then(() => console.log('BOOTED'));"],
    { env: base, encoding: 'utf8', timeout: 30_000 },
  );
  return { status: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const PASS = 'a-real-looking-pct-service-password';
const PCT = { PCT_BASE_URL: 'https://pct.example.com', PCT_SVC_USER: 'svc-mcp@example.com' };

describe('PCT connection at boot', () => {
  it('boots in production with no PCT connection at all, and never mentions it', () => {
    const r = boot({});
    expect(r.output).toContain('BOOTED');
    expect(r.output).not.toContain('PCT_');
  });

  it('boots in production with a real password', () => {
    expect(boot({ ...PCT, PCT_SVC_PASS: PASS }).output).toContain('BOOTED');
  });

  it('refuses a placeholder password once one is set, naming the variable but never the value', () => {
    const r = boot({ ...PCT, PCT_SVC_PASS: 'changeme-changeme-changeme' });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('PCT_SVC_PASS');
    expect(r.output).not.toContain('changeme-changeme');
  });

  it('refuses a password shorter than 16 characters', () => {
    const r = boot({ ...PCT, PCT_SVC_PASS: 'short-but-12' });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('PCT_SVC_PASS');
  });

  it('refuses a service user that is not an email - PCT logs in by email', () => {
    const r = boot({ ...PCT, PCT_SVC_USER: 'svc-mcp', PCT_SVC_PASS: PASS });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('PCT_SVC_USER');
  });

  it('boots over plaintext http with a warning, because PCT production is http today', () => {
    const r = boot({ ...PCT, PCT_BASE_URL: 'http://10.0.0.30:3000', PCT_SVC_PASS: PASS });
    expect(r.output).toContain('BOOTED');
    expect(r.output).toContain('PCT_BASE_URL is plaintext http (http://10.0.0.30:3000)');
    expect(r.output).not.toContain(PASS);
  });
});

describe('PCT tools when unconfigured', () => {
  it('advertises no pct_* tool, so absence reads as absence rather than as a broken tool', async () => {
    // test/setup.ts sets no PCT_* variable, and vitest isolates modules per file.
    const index = await import('../src/tools/pct/index.js');
    expect(index.pctTools).toEqual([]);
    expect(index.allPctTools.length).toBeGreaterThan(0);
  });
});
