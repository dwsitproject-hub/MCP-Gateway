/**
 * Minimal PCT (Procurement Control Tower) backend mock.
 *
 * Reproduces the contract read from the PCT source (Backend/src, 10 Dec 2026), because
 * each of these would hide a defect if the mock were friendlier than PCT:
 *
 *   1. Login is POST /auth/local/login with `email` (not `username`), OUTSIDE /api/v1.
 *      The body carries a profile, never a token: the credential is the opaque
 *      `pct_sid` cookie, and Authorization: Bearer is never read.
 *   2. /api/v1/detail REJECTS unknown query parameters with 400. A tool that forwarded
 *      a global-filter key PCT does not accept there (scope, lifecycle, vendorType)
 *      would fail here exactly as it would against PCT.
 *   3. Errors are application/problem+json { type: "/problems/<code>", title, status }.
 *   4. Nulls stay null: a KPI PCT cannot compute has value null, never 0.
 */
import express, { type Express, type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';

export const MOCK_EMAIL = 'svc-mcp@example.com';
export const MOCK_PASSWORD = 'a-long-enough-pct-password';

export interface MockPctState {
  requests: Array<{ method: string; path: string; query: Record<string, unknown>; cookie: string | undefined; origin: string | undefined; auth: string | undefined }>;
  logins: number;
  loginBodies: unknown[];
  sessions: Set<string>;
  /** Simulates PCT expiring every live session (idle timeout) before the next request. */
  expireOnce: boolean;
  /** Every data request answers 401 even with a fresh session. */
  rejectAll: boolean;
  /** Login succeeds, every data route answers 403 password-change-required. */
  mustChangePassword: boolean;
  /** Serve the open-items summary without the 11 Dec prFollowup / prBlanket fields. */
  legacyOpenItems: boolean;
  /** Delay login, to prove concurrent first calls share one login. */
  loginDelayMs: number;
  /** Make the login itself fail as PCT does: 401 invalid-credentials or 423 account-locked. */
  refuseLogin: 'invalid-credentials' | 'account-locked' | null;
}

export function freshPctState(): MockPctState {
  return {
    requests: [],
    logins: 0,
    loginBodies: [],
    sessions: new Set(),
    expireOnce: false,
    rejectAll: false,
    mustChangePassword: false,
    legacyOpenItems: false,
    loginDelayMs: 0,
    refuseLogin: null,
  };
}

/** YYYY-MM-DD for today + n days in WIB, the calendar the tools use. */
export function wibDate(offsetDays: number): string {
  const wib = new Date(Date.now() + 7 * 3_600_000 + offsetDays * 86_400_000);
  return wib.toISOString().slice(0, 10);
}

const problem = (res: Response, status: number, code: string, detail?: string): void => {
  res.status(status).type('application/problem+json').send(
    JSON.stringify({ type: `/problems/${code}`, title: code, status, ...(detail ? { detail } : {}), requestId: 'mock' }),
  );
};

const DETAIL_QUERY_PARAMS = new Set([
  'status', 'matCat', 'spendCategory', 'matGroup', 'plant', 'company', 'purchOrg', 'purchGroup',
  'priority', 'monthKey', 'year', 'prDocType', 'poDocType', 'oiStage', 'q', 'ageBand', 'moneyState', 'paidState',
  'segment', 'followup', 'blanket', 'excludeSto', 'includeDeleted', 'onlyOpen', 'onlyDirectPo', 'onlyReleaseExempt',
  'sort', 'dir', 'limit', 'cursor', 'facets',
]);

type Row = Record<string, unknown>;

function line(over: Row): Row {
  return {
    prNo: null, prItem: null, descr: 'ITEM', company: '1000', companyFull: 'PT Example', plant: '1101 — Plant A',
    plantName: 'Plant A', prQty: 1, uom: 'EA', grQtyTotal: null, matGroup: 'MG1', matCat: 'Spareparts',
    spendCategory: 'MRO', pCat: '03-Standard', status: 'PO-No GR', prNextApprover: null, reqDate: '2026-10-01',
    unrelDays: null, praDays: null, poNo: null, poItem: null, poSplit: null, poMatDesc: null, poQty: null, poUom: null,
    poDate: null, vendorCode: null, supplier: null, poNextApprover: null, poaDays: null, poDeliveryDate: null,
    grDate: null, currencyCode: null, netOrderValue: null, netOrderValueUsd: null, poValueIdr: null, prValueIdr: null,
    purchOrg: 'PRO1', purchGroup: 'P01', requisitioner: 'REQ1', prFollowup: null, prBlanket: null,
    prCreatedBy: 'USER1', poCreatedBy: null, ageDays: 10, flags: [],
    ...over,
  };
}

/** The population: unapproved PRs, unapproved POs, open POs with delivery dates around today. */
export function detailRows(): Row[] {
  return [
    // Unapproved PRs: 1000001 has two lines and is the oldest.
    line({ prNo: '1000001', prItem: 10, status: 'Unapproved PR', ageDays: 95, unrelDays: 95, prNextApprover: 'APPROVER-A', prValueIdr: 5_000_000, prFollowup: 'Need Info' }),
    line({ prNo: '1000001', prItem: 20, status: 'Unapproved PR', ageDays: 95, unrelDays: 95, prNextApprover: 'APPROVER-A', prValueIdr: null }),
    line({ prNo: '1000002', prItem: 10, status: 'Unapproved PR', ageDays: 4, unrelDays: 4, prNextApprover: 'APPROVER-B', prValueIdr: 1_000_000 }),
    // PO awaiting approval.
    line({ prNo: '1000003', prItem: 10, status: 'PO-Not Approved', poNo: '4500000001', poItem: 10, poDate: '2026-11-20', ageDays: 19, poNextApprover: 'BUYER-LEAD', poValueIdr: 12_500_000, currencyCode: 'IDR', netOrderValue: 12_500_000, vendorCode: 'LN100234', supplier: 'PT VENDOR SATU' }),
    // Open POs with delivery dates: two inside a 14-day window, one past due, one far out, one undated.
    line({ prNo: '1000004', prItem: 10, status: 'PO-No GR', poNo: '4500000002', poItem: 10, poDate: '2026-11-01', poDeliveryDate: wibDate(3), vendorCode: 'LN100234', supplier: 'PT VENDOR SATU', poQty: 5, poUom: 'EA', poValueIdr: 2_000_000 }),
    line({ prNo: '1000005', prItem: 10, status: 'Partially Delivered', poNo: '4500000003', poItem: 20, poDate: '2026-11-05', poDeliveryDate: wibDate(10), vendorCode: 'IN200001', supplier: 'GLOBAL PARTS LTD', poQty: 8, grQtyTotal: 3, poValueIdr: null, currencyCode: 'USD', netOrderValue: 400 }),
    line({ prNo: '1000006', prItem: 10, status: 'PO-No GR', poNo: '4500000004', poItem: 10, poDeliveryDate: wibDate(-5), vendorCode: 'LN100234', supplier: 'PT VENDOR SATU' }),
    line({ prNo: '1000007', prItem: 10, status: 'PO-No GR', poNo: '4500000005', poItem: 10, poDeliveryDate: wibDate(40), vendorCode: 'LN100235', supplier: 'PT VENDOR DUA' }),
    line({ prNo: '1000008', prItem: 10, status: 'PO-No GR', poNo: '4500000006', poItem: 10, poDeliveryDate: null, vendorCode: 'LN100235', supplier: 'PT VENDOR DUA' }),
    // A PR whose number CONTAINS another's - q is a substring match in PCT.
    line({ prNo: '11000001', prItem: 10, status: 'Delivered', poNo: '4500000007', poItem: 10 }),
  ];
}

function list(v: unknown): string[] {
  if (v === undefined) return [];
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

function compare(a: unknown, b: unknown, dir: 'asc' | 'desc'): number {
  // NULLS LAST in both directions, as PCT's ORDER BY says.
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return dir === 'desc' ? -r : r;
}

export function createMockPct(state: MockPctState): Express {
  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    state.requests.push({
      method: req.method,
      path: req.path,
      query: { ...req.query },
      cookie: req.get('cookie'),
      origin: req.get('origin'),
      auth: req.get('authorization'),
    });
    next();
  });

  app.post('/auth/local/login', async (req: Request, res: Response) => {
    state.logins += 1;
    state.loginBodies.push(req.body);
    if (state.loginDelayMs > 0) await new Promise((r) => setTimeout(r, state.loginDelayMs));
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) return problem(res, 400, 'invalid-body', 'email and password are required');
    if (state.refuseLogin === 'account-locked') return problem(res, 423, 'account-locked', 'Account locked.');
    if (state.refuseLogin === 'invalid-credentials') return problem(res, 401, 'invalid-credentials', 'Invalid email or password.');
    if (email !== MOCK_EMAIL || password !== MOCK_PASSWORD) return problem(res, 401, 'invalid-credentials', 'Invalid email or password.');
    const sid = randomBytes(16).toString('base64url');
    state.sessions.add(sid);
    res.setHeader('Set-Cookie', [`pct_sid=${sid}; Path=/; HttpOnly; SameSite=Lax`]);
    return res.json({ userId: 'u-svc', email, displayName: 'MCP Service' });
  });

  // Session gate for everything under /api/v1, as role() does.
  app.use('/api/v1', (req, res, next) => {
    if (state.expireOnce) {
      state.sessions.clear();
      state.expireOnce = false;
    }
    const sid = /(?:^|;\s*)pct_sid=([^;]+)/.exec(req.get('cookie') ?? '')?.[1];
    if (state.rejectAll || sid === undefined || !state.sessions.has(sid)) return problem(res, 401, 'not-authenticated', 'Not signed in');
    if (state.mustChangePassword) return problem(res, 403, 'password-change-required', 'Change your password first.');
    return next();
  });

  app.get('/api/v1/dataset/current', (_req, res) => {
    res.json({
      datasetVersionId: 'v-42',
      asOfDate: '2026-12-09',
      asOfSource: 'feed',
      publishedAt: '2026-12-10T00:30:00.000Z',
      publishedBy: null,
      sourceKind: 'synology',
      sourceLabel: 'nightly',
      prDateRange: { from: '2025-01-02', to: '2026-12-09' },
      poDateRange: { from: '2025-01-03', to: '2026-12-09' },
      freshnessState: 'caveats',
      timeFreshness: 'current',
      validationSummary: { blocker: 0, caveat: 1, warning: 2, info: 3 },
      activeCaveats: [{ ruleId: 'fx-missing', message: 'Some lines have no FX rate', disablesKpis: [] }],
      feeds: [{ feed: 'pr', filename: 'pr.xlsx', rowCount: 100, rowDelta: null, sha256Short: 'abc' }],
    });
  });

  app.get('/api/v1/kpi', (req, res) => {
    const ids = list(req.query.ids);
    const all: Row[] = [
      { kpiId: 'total_po_amount', title: 'Total PO Amount', status: 'ok', value: 1234567.89, numerator: null, denominator: null, sampleSize: 900, unit: 'usd', currencyBasis: 'usd_strict', severity: null, threshold: null, statusReason: null, detail: { value_idr: null }, drillToken: 'secret-drill-token' },
      { kpiId: 'po_line_items', title: 'PO Line Items', status: 'ok', value: 900, sampleSize: 900, unit: 'count', currencyBasis: null, detail: { chip_emergency: 3 }, drillToken: 'secret-drill-token' },
      { kpiId: 'cycle_delivery', title: 'Delivery cycle', status: 'unavailable', value: null, sampleSize: 0, unit: 'days', currencyBasis: null, statusReason: 'not computed under a filter', detail: null, drillToken: null },
      { kpiId: 'pending_pr_approvals', title: 'Pending PR approvals', status: 'ok', value: 3, sampleSize: 3, unit: 'count', currencyBasis: null, detail: null, drillToken: 'secret-drill-token' },
    ];
    res.json({
      datasetVersionId: 'v-42',
      asOfDate: '2026-12-09',
      appliedFilters: { ...req.query, ids: undefined },
      computed: Object.keys(req.query).some((k) => k !== 'ids') ? 'live' : 'precomputed',
      kpis: all.filter((k) => ids.length === 0 || ids.includes(String(k.kpiId))),
    });
  });

  app.get('/api/v1/filters', (_req, res) => {
    res.json({
      datasetVersionId: 'v-42',
      company: [{ value: '1000', label: '1000 — PT Example' }],
      plant: [{ value: '1101', label: '1101 — Plant A', companies: ['1000'] }],
      purchOrg: [{ value: 'PRO1', label: 'PRO1' }, { value: 'PRO2', label: 'PRO2' }],
      monthKey: [{ value: '2026-12', label: 'Dec 2026' }],
      year: [{ value: '2026', label: '2026' }],
      spendCategory: [{ value: 'MRO', label: 'MRO' }],
    });
  });

  app.get('/api/v1/openitems/summary', (_req, res) => {
    const stage = (key: string, name: string, status: string, count: number, docs: number, docUnit: 'PR' | 'PO', oldest: number | null): Row => ({
      key, name, sub: `${name} sub`, count, bands: [1, 0, 0, 0, count - 1, 0], pastSla: count - 1, overLate: 0, oldest,
      emergency: 0, urgent: 1, standard: count - 1, prioUnset: 0, standardLabels: ['03-Standard', '04-Planned'],
      detailFilter: { status }, docs, docUnit,
    });
    const body: Row = {
      datasetVersionId: 'v-42',
      asOfDate: '2026-12-09',
      pastSlaDays: 15,
      lateDays: 150,
      bands: [
        { key: '<7', label: '< 7 d' }, { key: '8-30', label: '8-30 d' }, { key: '31-60', label: '31-60 d' },
        { key: '61-90', label: '61-90 d' }, { key: '91-150', label: '91-150 d' }, { key: '>150', label: '> 150 d' },
      ],
      stages: [
        stage('pr_not_approved', 'PR not approved', 'Unapproved PR', 3, 2, 'PR', 95),
        stage('pr_no_po', 'PR approved, no PO', 'PR Approved-No PO', 0, 0, 'PR', null),
        stage('po_pending_approval', 'PO pending approval', 'PO-Not Approved', 1, 1, 'PO', 19),
      ],
      categories: [
        { desk: 'Spareparts', label: 'Spareparts', open: 7, overLate: 0, oldest: 95, bands: [1, 1, 1, 1, 3, 0], detailFilter: { matCat: 'Spareparts' }, stageAging: [] },
      ],
      categoryFilter: { applied: {}, options: {} },
      money: {
        deliveredNotInvoiced: { key: 'dni', name: 'Delivered not invoiced', count: 2, valueIdr: 3_000_000, note: 'n' },
        invoicedNotPaid: { key: 'inp', name: 'Invoiced not paid', count: 1, valueIdr: null, note: 'n' },
        coupaCoverage: null,
      },
      totalOpen: 9,
      totalPastSla: 6,
      totalPrs: 8,
      totalPos: 6,
      detailFilter: { status: 'Unapproved PR,PR Approved-No PO,PO-Not Approved,HOLD PO,PO-No GR,Partially Delivered' },
      filterIgnored: [],
    };
    if (!state.legacyOpenItems) {
      body.prFollowup = [
        { key: 'need_info', label: 'Need Info', lines: 1, prs: 1 },
        { key: 'on_hold', label: 'On hold', lines: 0, prs: 0 },
        { key: 'proceed', label: 'Proceed', lines: 0, prs: 0 },
        { key: 'none', label: 'No status', lines: 2, prs: 2 },
      ];
      body.prBlanket = { lines: 1, prs: 1 };
    }
    res.json(body);
  });

  app.get('/api/v1/detail', (req, res) => {
    for (const k of Object.keys(req.query)) {
      if (!DETAIL_QUERY_PARAMS.has(k)) return problem(res, 400, 'invalid-parameter', `Unknown query parameter: ${k}`);
    }
    let rows = detailRows();
    const statuses = list(req.query.status);
    if (statuses.length > 0) rows = rows.filter((r) => statuses.includes(String(r.status)));
    const q = req.query.q === undefined ? undefined : String(req.query.q).toLowerCase();
    if (q !== undefined) {
      rows = rows.filter((r) =>
        ['prNo', 'poNo', 'descr', 'supplier', 'vendorCode'].some((k) => r[k] !== null && String(r[k]).toLowerCase().includes(q)),
      );
    }
    const sortKey = req.query.sort === undefined ? undefined : String(req.query.sort);
    const dir = req.query.dir === 'desc' ? 'desc' : 'asc';
    if (sortKey !== undefined) rows = [...rows].sort((a, b) => compare(a[sortKey] ?? null, b[sortKey] ?? null, dir));
    const limit = Math.min(Math.max(Number(req.query.limit ?? 200), 1), 1000);
    const offset = Number(req.query.cursor ?? 0);
    const page = rows.slice(offset, offset + limit);
    return res.json({
      datasetVersionId: 'v-42',
      asOfDate: '2026-12-09',
      totalCount: rows.length,
      columns: [],
      rows: page,
      appliedFilters: {},
      nextCursor: offset + page.length < rows.length ? String(offset + page.length) : null,
      facets: {},
    });
  });

  const vendorRows: Row[] = [
    { vendorCode: 'LN100234', vendorName: 'PT VENDOR SATU', poCount: 3, lineCount: 4, spendUsd: 1500.5, spendIdr: 24_000_000, otdPct: 66.7, avgDaysLate: 4.5, openExposureUsd: 120, openExposureIdr: 2_000_000 },
    { vendorCode: 'LN100235', vendorName: 'PT VENDOR DUA', poCount: 2, lineCount: 2, spendUsd: null, spendIdr: 9_000_000, otdPct: null, avgDaysLate: null, openExposureUsd: 0, openExposureIdr: 0 },
  ];

  app.get('/api/v1/entity/vendors', (req, res) => {
    const q = String(req.query.q ?? '').toLowerCase();
    const rows = vendorRows.filter((v) => q === '' || `${String(v.vendorCode)} ${String(v.vendorName)}`.toLowerCase().includes(q));
    res.json({ datasetVersionId: 'v-42', asOfDate: '2026-12-09', totalVendors: rows.length, rows });
  });

  app.get('/api/v1/entity/vendor/:code', (req, res) => {
    const v = vendorRows.find((r) => r.vendorCode === req.params.code);
    if (v === undefined) return problem(res, 404, 'not-found', 'Unknown vendor');
    return res.json({
      datasetVersionId: 'v-42',
      asOfDate: '2026-12-09',
      vendorCode: v.vendorCode,
      vendorName: v.vendorName,
      coupaSupplier: null,
      bio: {
        firstSeen: '2025-02-01', lastSeen: '2026-12-01', poCount: v.poCount, lineCount: v.lineCount, spendUsd: v.spendUsd,
        spendIdr: v.spendIdr, otdPct: v.otdPct, otdCaveat: 'Only lines with both dates count.', avgDaysLate: v.avgDaysLate,
        openExposureUsd: v.openExposureUsd, openExposureIdr: v.openExposureIdr, deliveredNotInvoicedUsd: null,
        deliveredNotInvoicedIdr: 0, reversalRatePct: null, onTimeVsRequested: null, onTimeVsRequestedReason: 'no requested dates',
      },
      deliveryAging: [
        { bucket: 'Early / on-time', count: 2 }, { bucket: 'within tolerance', count: 0 }, { bucket: '8-14d late', count: 1 },
        { bucket: '15-30d late', count: 0 }, { bucket: '>30d late', count: 0 },
      ],
      poTotals: { lines: 4, pos: 3, valueIdr: 24_000_000, valueUsd: null, usdComplete: false },
      poHistory: [{ poNo: '4500000002' }],
      grHistory: [],
    });
  });

  app.get('/api/v1/entity/vendor-otd', (req, res) => {
    res.json({
      datasetVersionId: 'v-42',
      toleranceDays: 7,
      note: 'Lines with a receipt and a delivery date; STO and deleted excluded.',
      sort: req.query.sort ?? 'lines',
      vendors: [
        { vendorCode: 'LN100234', vendorName: 'PT VENDOR SATU', onTime: 2, late: 1, avgLateDays: 4.5, categories: ['MRO'] },
        { vendorCode: 'LN100235', vendorName: 'PT VENDOR DUA', onTime: 0, late: 0, avgLateDays: null, categories: [] },
      ],
    });
  });

  // Anything else: Express's own 404, which is NOT problem+json - a missing route.
  return app;
}
