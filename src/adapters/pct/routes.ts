/**
 * Procurement Control Tower (PCT) route contracts - read-only.
 *
 * READ FROM THE PCT SOURCE ON 10 DEC 2026 (Backend/src/api/routes.ts and routes_extra.ts,
 * branch enh-1119), NOT PROBED. Nothing here has met a live PCT yet: run
 * `cli.js pct:verify` against staging before trusting a route, the lesson KLIP taught
 * at the cost of weeks (thirteen routes written from assumptions, all thirteen wrong).
 *
 * THIS MAP IS THE GUARD'S ALLOWLIST. Unlike JPS, where any GET under the mount is
 * permitted, a PCT GET must match a route declared here. PCT has GETs with side effects:
 *   - /detail/export.xlsx, /drill/:token/export.xlsx and /snapshot write audit rows and
 *     produce files (up to 150,000 rows);
 *   - /coupa/sourcing/event/:id calls Coupa live and WRITES the answer into PCT's database.
 * "Read-only" therefore has to mean "only these reads", not "only GET".
 *
 * ROLE: every route below works for role `analyst` with a *,*,* data scope. A `viewer`
 * cannot read /detail, /openitems/summary or Vendor 360. /entity/vendors and
 * /entity/vendor-otd additionally need the `vendors` page grant for a non-admin.
 *
 * No `method` field, as in the JPS map: a mutation is not something this file can
 * describe. The single POST (the login) is a constant in client.ts, not a route.
 */

export interface PctRoute {
  /** Path from the PCT origin. A segment ":name" is one URL-safe path parameter. */
  path: string;
  /** Query parameters PCT reads on this route, as PCT spells them. */
  params: readonly string[];
  minRole: 'viewer' | 'analyst';
  /** Page grant a non-admin also needs, where PCT gates the route by page. */
  page?: string;
  notes: string;
}

/** The global filter as parseGlobalFilter reads it (modules/analytics/globalfilter.ts). */
export const GLOBAL_FILTER_PARAMS = [
  'year', 'monthKey', 'company', 'plant', 'purchOrg', 'segment', 'spendCategory', 'vendorType',
] as const;

export const pctRoutes = {
  datasetCurrent: {
    path: '/api/v1/dataset/current',
    params: [],
    minRole: 'viewer',
    notes:
      'The published dataset: asOfDate (YYYY-MM-DD), publishedAt, freshnessState (current|ageing|stale|caveats), ' +
      'validationSummary and activeCaveats. { datasetVersionId: null, state: "no_data" } when nothing is published.',
  },
  kpi: {
    path: '/api/v1/kpi',
    params: ['ids', ...GLOBAL_FILTER_PARAMS],
    minRole: 'viewer',
    notes:
      'kpis[] { kpiId, title, status ok|insufficient_sample|disabled|unavailable, value, unit ' +
      'ratio|percent|days|usd|idr|count, currencyBasis, sampleSize, detail{value_idr,...}, drillToken }. A value PCT ' +
      'cannot compute is null with status unavailable, never 0. drillToken is bound to the caller\'s session. ' +
      'Needs a *,*,* scope (403 scope-restricted otherwise).',
  },
  filters: {
    path: '/api/v1/filters',
    params: [],
    minRole: 'viewer',
    notes: 'Filter option lists: company, plant, purchOrg, monthKey, year, spendCategory as [{ value, label }].',
  },
  openItemsSummary: {
    path: '/api/v1/openitems/summary',
    // scope: PCT's All / Open only / Complete (GR) toggle. Since 11 Dec 2026 the
    // summary follows it, and with none set it counts completed lines too; the
    // tools ask for 'open', which is what "open items" means.
    params: [...GLOBAL_FILTER_PARAMS, 'scope', 'catPlant', 'catPrType', 'catPoType', 'catStage'],
    minRole: 'analyst',
    notes:
      'stages[] per open status (count, docs, bands[6], pastSla, overLate, oldest|null, priority mix), categories[], ' +
      'money (delivered-not-invoiced, invoiced-not-paid, IDR), totals, and from 11 Dec 2026 prFollowup[4] and ' +
      'prBlanket - absent on a PCT older than that. Ages are against the dataset as-of date.',
  },
  detail: {
    path: '/api/v1/detail',
    params: [
      'status', 'matCat', 'spendCategory', 'matGroup', 'plant', 'company', 'purchOrg', 'purchGroup', 'priority',
      'monthKey', 'year', 'prDocType', 'poDocType', 'oiStage', 'q', 'ageBand', 'moneyState', 'paidState', 'segment',
      'followup', 'blanket', 'excludeSto', 'includeDeleted', 'onlyOpen', 'onlyDirectPo', 'onlyReleaseExempt', 'sort',
      'dir', 'limit', 'cursor', 'facets',
    ],
    minRole: 'analyst',
    notes:
      'One row per PR item x linked PO line (core.v_detail). REJECTS UNKNOWN PARAMETERS with 400, so the global ' +
      'filter keys it does not take (scope, lifecycle, vendorType, sizeBand, managedBy) must never be forwarded. ' +
      'limit 1..1000 (default 200), cursor = offset, totalCount returned, sort NULLS LAST in both directions. ' +
      'q is an ILIKE substring over pr_no, po_no, descriptions, supplier, vendor code, plant and WBS.',
  },
  vendors: {
    path: '/api/v1/entity/vendors',
    params: ['q', 'limit', 'offset', 'sort', 'dir', ...GLOBAL_FILTER_PARAMS],
    minRole: 'analyst',
    page: 'vendors',
    notes: 'Vendor list: vendorCode, vendorName, spendUsd|null, spendIdr, otdPct|null, avgDaysLate|null, open exposure. limit <= 200.',
  },
  vendor: {
    path: '/api/v1/entity/vendor/:code',
    params: [...GLOBAL_FILTER_PARAMS],
    minRole: 'analyst',
    notes: 'Vendor 360: bio { otdPct, otdCaveat, avgDaysLate, spend, open exposure, ... }, deliveryAging[5], poTotals. 404 for an unknown code.',
  },
  vendorOtd: {
    path: '/api/v1/entity/vendor-otd',
    params: ['limit', 'sort', ...GLOBAL_FILTER_PARAMS],
    minRole: 'analyst',
    page: 'vendors',
    notes: 'OTD ranking: vendors[] { vendorCode, vendorName, onTime, late, avgLateDays|null }, toleranceDays. sort lines|late|latePct|avgLate, limit <= 100.',
  },
} as const satisfies Record<string, PctRoute>;

export type PctRouteName = keyof typeof pctRoutes;

/** The one POST the client may send: the service-account login, OUTSIDE /api/v1. */
export const PCT_LOGIN_PATH = '/auth/local/login';
