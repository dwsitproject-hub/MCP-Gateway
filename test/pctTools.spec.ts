/**
 * The pct_* tools against a mock PCT, through the real client, session, runner and
 * envelope. The mock reproduces PCT's contract (see fixtures/mockPct.ts): email login
 * outside /api/v1, the pct_sid cookie, problem+json errors, and a /detail endpoint that
 * rejects unknown query parameters exactly as PCT does.
 */
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockPct, freshPctState, MOCK_EMAIL, MOCK_PASSWORD, wibDate, type MockPctState } from './fixtures/mockPct.js';
import { PORTS } from './fixtures/ports.js';

vi.mock('../src/core/audit.js', () => ({
  write: vi.fn().mockResolvedValue(undefined),
  newRequestId: () => 'test-request',
}));

const PORT = PORTS.pctTools;
let server: Server;
let state: MockPctState;

type Index = typeof import('../src/tools/pct/index.js');
type Session = typeof import('../src/adapters/pct/session.js');
let index: Index;
let session: Session;
let runTool: typeof import('../src/mcp/runner.js')['runTool'];

const ctx = { requestId: 'test-request', userId: 'tester@example.com' };

beforeAll(async () => {
  process.env.PCT_ENV = 'staging';
  process.env.PCT_BASE_URL = `http://127.0.0.1:${PORT}`;
  process.env.PCT_SVC_USER = MOCK_EMAIL;
  process.env.PCT_SVC_PASS = MOCK_PASSWORD;

  state = freshPctState();
  await new Promise<void>((resolve) => {
    server = createMockPct(state).listen(PORT, '127.0.0.1', resolve);
  });
  index = await import('../src/tools/pct/index.js');
  session = await import('../src/adapters/pct/session.js');
  runTool = (await import('../src/mcp/runner.js')).runTool;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  Object.assign(state, freshPctState());
  session.resetPctSession();
});

function tool(name: string) {
  const def = index.pctTools.find((t) => t.name === name);
  if (def === undefined) throw new Error(`no tool ${name}`);
  return def;
}

async function run(name: string, args: Record<string, unknown> = {}) {
  const { z } = await import('zod');
  const def = tool(name);
  const parsed = z.strictObject(def.inputShape).parse(args);
  return def.handler(parsed as never, ctx);
}

/** Through the runner, so the envelope and the error shape are what a client receives. */
async function envelope(name: string, args: Record<string, unknown> = {}) {
  const { z } = await import('zod');
  const def = tool(name);
  const parsed = z.strictObject(def.inputShape).parse(args) as Record<string, unknown>;
  const res = await runTool(def, parsed, ctx);
  return JSON.parse(res.content[0]?.text ?? '{}') as Record<string, any>;
}

const dataRequests = () => state.requests.filter((r) => r.path.startsWith('/api/v1'));

describe('registration', () => {
  it('advertises the eight pct_* tools when PCT is configured, every one read-only', () => {
    expect(index.pctToolNames).toEqual([
      'pct_overview',
      'pct_open_items',
      'pct_pending_approvals',
      'pct_search_lines',
      'pct_po_status',
      'pct_vendor_performance',
      'pct_upcoming_deliveries',
      'pct_reference',
    ]);
    for (const t of index.pctTools) {
      expect(t.readOnly).not.toBe(false);
      expect(t.description).toMatch(/READ-ONLY/);
    }
  });
});

describe('session', () => {
  it('logs in with the EMAIL field, sends only the session cookie, and no Origin or Bearer', async () => {
    await run('pct_reference', { include_filter_options: true });
    expect(state.logins).toBe(1);
    expect(state.loginBodies[0]).toEqual({ email: MOCK_EMAIL, password: MOCK_PASSWORD });
    const req = dataRequests()[0];
    expect(req?.cookie).toMatch(/^pct_sid=/);
    expect(req?.auth).toBeUndefined();
    expect(req?.origin).toBeUndefined();
  });

  it('reuses one session across calls', async () => {
    await run('pct_reference', {});
    await run('pct_reference', {});
    expect(state.logins).toBe(1);
  });

  it('collapses concurrent first calls into ONE login (PCT rate-limits login to 10/min per IP)', async () => {
    state.loginDelayMs = 50;
    await Promise.all([run('pct_reference', {}), run('pct_reference', {}), run('pct_reference', {})]);
    expect(state.logins).toBe(1);
  });

  it('re-logs in once when PCT expires the session, and the call still succeeds', async () => {
    await run('pct_reference', {});
    state.expireOnce = true;
    const out = await run('pct_reference', {});
    expect(state.logins).toBe(2);
    expect((out.data as any).filter_options).not.toBeNull();
    expect(session.isPctDegraded()).toBe(false);
  });

  it('a second 401 after re-login is UPSTREAM_AUTH and flips degraded', async () => {
    state.rejectAll = true;
    const env = await envelope('pct_overview');
    expect(env.error.code).toBe('UPSTREAM_AUTH');
    expect(env.error.message).toMatch(/PCT/);
    expect(session.isPctDegraded()).toBe(true);
    expect(state.logins).toBe(2);
  });

  it('a refused login is UPSTREAM_AUTH and degraded, and is never retried in a loop', async () => {
    // PCT locks the account after 5 failures, so a retry loop would lock it out.
    state.refuseLogin = 'invalid-credentials';
    const env = await envelope('pct_reference', {});
    expect(env.error.code).toBe('UPSTREAM_AUTH');
    expect(state.logins).toBe(1);
    expect(session.isPctDegraded()).toBe(true);
  });

  it('a locked account is reported as locked, so nobody keeps retrying into the lockout', async () => {
    state.refuseLogin = 'account-locked';
    const env = await envelope('pct_reference', {});
    expect(env.error.code).toBe('UPSTREAM_AUTH');
    expect(env.error.message).toMatch(/locked/i);
  });

  it('names must-change-password as the cause, instead of an empty or generic failure', async () => {
    state.mustChangePassword = true;
    const env = await envelope('pct_overview');
    expect(env.error.code).toBe('UPSTREAM_AUTH');
    expect(env.error.message).toMatch(/change its password/i);
    // A permission problem on one route is not a dead credential.
    expect(session.isPctDegraded()).toBe(false);
  });
});

describe('pct_overview', () => {
  it('states the dataset as-of and keeps a KPI PCT could not compute as null, never 0', async () => {
    const env = await envelope('pct_overview');
    expect(env.source).toMatch(/^PCT staging/);
    expect(env._integrity).toMatch(/Procurement Control Tower/);
    expect(env.units).toMatch(/USD/);
    const d = env.data;
    expect(d.dataset.as_of_date).toBe('2026-12-09');
    expect(d.dataset.freshness).toBe('caveats');
    expect(d.dataset.active_caveats[0].message).toBe('Some lines have no FX rate');
    const cycle = d.kpis.find((k: any) => k.id === 'cycle_delivery');
    expect(cycle.value).toBeNull();
    expect(cycle.status).toBe('unavailable');
    const amount = d.kpis.find((k: any) => k.id === 'total_po_amount');
    expect(amount.unit).toBe('usd');
    expect(amount.value_idr).toBeNull();
    // The drill token is bound to the service account's PCT session: never handed out.
    expect(JSON.stringify(d)).not.toContain('secret-drill-token');
  });

  it('forwards the global filter under PCT\'s own parameter names', async () => {
    await run('pct_overview', { year: '2026', plant: ['1101'], purch_org: ['PRO1'], segment: 'project' });
    const kpi = dataRequests().find((r) => r.path === '/api/v1/kpi');
    expect(kpi?.query).toMatchObject({ year: '2026', plant: '1101', purchOrg: 'PRO1', segment: 'project' });
  });
});

describe('pct_open_items', () => {
  it('returns stages with aging by band label, totals, and the PR follow-up breakdown', async () => {
    const out = await run('pct_open_items');
    const d = out.data as any;
    expect(d.totals).toEqual({ open_lines: 9, past_sla_lines: 6, open_prs: 8, open_pos: 6 });
    const pr = d.stages.find((s: any) => s.key === 'pr_not_approved');
    expect(pr.status).toBe('Unapproved PR');
    expect(pr.documents).toBe(2);
    expect(pr.document_unit).toBe('PR');
    expect(pr.aging['91-150 d']).toBe(2);
    const empty = d.stages.find((s: any) => s.key === 'pr_no_po');
    expect(empty.oldest_days).toBeNull();
    expect(d.pr_followup.map((f: any) => f.key)).toEqual(['need_info', 'on_hold', 'proceed', 'none']);
    expect(d.pr_blanket).toEqual({ lines: 1, prs: 1 });
    expect(d.money.invoiced_not_paid.value_idr).toBeNull();
  });

  it('says plainly when this PCT version does not serve the follow-up breakdown', async () => {
    state.legacyOpenItems = true;
    const d = (await run('pct_open_items')).data as any;
    expect(d.pr_followup).toBeNull();
    expect(d.pr_blanket).toBeNull();
    expect(d.version_note).toMatch(/not served/i);
  });
});

describe('pct_pending_approvals', () => {
  it('lists unapproved PRs oldest first, one entry per document, with PCT\'s own totals', async () => {
    const d = (await run('pct_pending_approvals', { kind: 'pr' })).data as any;
    expect(d.prs.total_lines).toBe(3);
    expect(d.prs.total_documents).toBe(2);
    expect(d.prs.oldest_first.map((p: any) => p.pr_no)).toEqual(['1000001', '1000002']);
    const first = d.prs.oldest_first[0];
    expect(first.lines).toBe(2);
    expect(first.age_days).toBe(95);
    expect(first.next_approver).toEqual(['APPROVER-A']);
    // One of its lines has no IDR value: the document total is unknown, not the sum of the rest.
    expect(first.value_idr).toBeNull();
    expect(d.pos).toBeUndefined();
    const detail = dataRequests().find((r) => r.path === '/api/v1/detail');
    expect(detail?.query).toMatchObject({ status: 'Unapproved PR', sort: 'ageDays', dir: 'desc' });
  });

  it('covers POs awaiting approval too', async () => {
    const d = (await run('pct_pending_approvals', {})).data as any;
    expect(d.pos.oldest_first[0]).toMatchObject({ po_no: '4500000001', age_days: 19, value_idr: 12_500_000 });
    expect(d.pos.total_documents).toBe(1);
  });
});

describe('pct_search_lines', () => {
  it('caps the rows, reports PCT\'s total count and sets truncated', async () => {
    const out = await run('pct_search_lines', { status: ['PO-No GR', 'Partially Delivered'], limit: 2 });
    expect(out.rowCount).toBe(2);
    expect(out.truncated).toBe(true);
    expect((out.data as any).total_matching_lines).toBe(5);
  });

  it('never sends a parameter PCT\'s /detail would reject', async () => {
    const env = await envelope('pct_search_lines', {
      q: 'vendor', year: '2026', plant: ['1101'], company: ['1000'], purch_org: ['PRO1'], segment: 'procurement',
      followup: ['need_info'], blanket: 'yes', age_band: 'past-sla', only_open: true, exclude_sto: true, sort: 'ageDays', dir: 'desc',
    });
    expect(env.error).toBeUndefined();
    const q = dataRequests().find((r) => r.path === '/api/v1/detail')?.query ?? {};
    expect(q).toMatchObject({ purchOrg: 'PRO1', ageBand: 'past-sla', onlyOpen: 'true', excludeSto: 'true' });
  });

  it('keeps a missing value null rather than zero', async () => {
    const d = (await run('pct_search_lines', { q: '4500000003' })).data as any;
    expect(d.lines[0].po_value_idr).toBeNull();
    expect(d.lines[0].currency).toBe('USD');
  });
});

describe('pct_po_status', () => {
  it('matches the number EXACTLY, not as the substring PCT searches by', async () => {
    const d = (await run('pct_po_status', { number: '1000001' })).data as any;
    expect(d.matched_as).toBe('PR');
    expect(d.lines.every((l: any) => l.pr_no === '1000001')).toBe(true);
    expect(d.lines).toHaveLength(2);
    expect(d.status_counts).toEqual({ 'Unapproved PR': 2 });
  });

  it('finds a PO by its number', async () => {
    const d = (await run('pct_po_status', { number: '4500000003' })).data as any;
    expect(d.matched_as).toBe('PO');
    expect(d.lines[0]).toMatchObject({ status: 'Partially Delivered', gr_qty_total: 3 });
  });

  it('an unknown number is a typed NOT_FOUND naming the dataset date', async () => {
    const env = await envelope('pct_po_status', { number: '9999999' });
    expect(env.error.code).toBe('NOT_FOUND');
    expect(env.error.message).toMatch(/2026-12-09/);
  });
});

describe('pct_vendor_performance', () => {
  it('resolves one vendor by name and returns its Vendor 360 OTD and delivery aging', async () => {
    const d = (await run('pct_vendor_performance', { vendor: 'vendor satu' })).data as any;
    expect(d.mode).toBe('vendor');
    expect(d.vendor.vendor_code).toBe('LN100234');
    expect(d.vendor.otd_pct).toBe(66.7);
    expect(d.vendor.delivery_aging).toHaveLength(5);
    expect(d.vendor.spend_usd).toBe(1500.5);
  });

  it('offers candidates instead of guessing when a name matches several vendors', async () => {
    const d = (await run('pct_vendor_performance', { vendor: 'PT VENDOR' })).data as any;
    expect(d.mode).toBe('candidates');
    expect(d.candidates).toHaveLength(2);
    expect(d.candidates[1].otd_pct).toBeNull();
  });

  it('ranks by late deliveries with no vendor given, and keeps a vendor with no measurable line null', async () => {
    const d = (await run('pct_vendor_performance', { sort_by: 'late' })).data as any;
    expect(d.mode).toBe('ranking');
    expect(d.tolerance_days).toBe(7);
    expect(d.vendors[0]).toMatchObject({ vendor_code: 'LN100234', on_time_lines: 2, late_lines: 1, late_pct: 33.3 });
    expect(d.vendors[1].late_pct).toBeNull();
    expect(dataRequests().find((r) => r.path === '/api/v1/entity/vendor-otd')?.query).toMatchObject({ sort: 'late' });
  });
});

describe('pct_upcoming_deliveries', () => {
  it('lists open PO lines due within the window, soonest first, and leaves out past-due and far-future lines', async () => {
    const d = (await run('pct_upcoming_deliveries', { days: 14 })).data as any;
    expect(d.window).toEqual({ from: wibDate(0), to: wibDate(14), days: 14 });
    expect(d.lines.map((l: any) => l.po_no)).toEqual(['4500000002', '4500000003']);
    expect(d.lines_in_window).toBe(2);
    expect(d.purchase_orders).toBe(2);
    const q = dataRequests().find((r) => r.path === '/api/v1/detail')?.query;
    expect(q).toMatchObject({ status: 'PO-No GR,Partially Delivered', sort: 'poDeliveryDate', dir: 'desc', excludeSto: 'true' });
  });
});

describe('pct_reference', () => {
  it('returns the status vocabulary, stages, segments and PCT\'s live filter options', async () => {
    const d = (await run('pct_reference', { include_filter_options: true })).data as any;
    expect(d.statuses.map((s: any) => s.status)).toContain('PO-Not Approved');
    expect(d.open_statuses).toHaveLength(6);
    expect(d.segments.map((s: any) => s.value)).toEqual(['procurement', 'project']);
    expect(d.filter_options.purch_org.map((p: any) => p.value)).toEqual(['PRO1', 'PRO2']);
  });
});
