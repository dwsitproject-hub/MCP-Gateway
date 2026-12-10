/**
 * pct_overview, pct_open_items, pct_reference - the page-level PCT tools.
 *
 * Each returns PCT's own aggregates as PCT computes them. None totals, averages or
 * converts anything: the Executive Summary KPIs and the Open Items cards already have
 * canonical definitions in PCT, and a lookalike computed here is how two numbers for one
 * question get born.
 */
import { z } from 'zod';
import { pctGet, type PctCallRecord } from './../../adapters/pct/session.js';
import { pctRoutes } from './../../adapters/pct/routes.js';
import type { ToolDefinition, ToolOutcome } from './../klip/types.js';
import {
  NULL_NOTE,
  PCT_OPEN_STATUSES,
  PCT_STATUSES,
  appliedFilter,
  datasetHeader,
  describePct,
  filterParams,
  filterShape,
  requirePct,
} from './common.js';

// ---------------------------------------------------------------------------
// pct_overview
// ---------------------------------------------------------------------------

/**
 * The Executive Summary tiles plus the page chrome counts. Ids read from the PCT
 * frontend (App.tsx) and packages/contracts, 10 Dec 2026.
 */
export const HEADLINE_KPIS = [
  'total_po_amount',
  'total_po_count',
  'po_line_items',
  'unique_suppliers',
  'open_po_commitment',
  'total_pr_items',
  'pr_not_approved',
  'pr_no_po',
  'open_items',
  'pending_pr_approvals',
  'pending_po_approvals',
  'cycle_pr_approval',
  'cycle_sourcing',
  'cycle_po_approval',
  'cycle_delivery',
  'otd_vs_requested',
] as const;

interface KpiRow {
  kpiId?: string;
  title?: string;
  status?: string;
  value?: number | null;
  sampleSize?: number | null;
  unit?: string | null;
  currencyBasis?: string | null;
  statusReason?: string | null;
  detail?: Record<string, unknown> | null;
}

interface KpiResponse {
  asOfDate?: string;
  computed?: string;
  kpis?: KpiRow[];
}

const overviewShape = { ...filterShape };

export const pctOverview: ToolDefinition<typeof overviewShape> = {
  name: 'pct_overview',
  title: 'PCT dataset freshness and headline KPIs',
  cap: HEADLINE_KPIS.length,
  description: describePct(
    'The Procurement Control Tower (PCT) at a glance: which dataset is published and how fresh it is (as-of ' +
      'date, freshness state, validation caveats), and the headline KPIs of its Executive Summary - total PO ' +
      'amount, PO count and line items, unique suppliers, open PO commitment, PR items, PRs not approved, PRs ' +
      'with no PO, open items, pending PR and PO approvals, the four cycle times (PR approval, sourcing, PO ' +
      'approval, delivery) and on-time delivery against the PO date. CALL THIS FIRST for any PCT question: it ' +
      'gives the as-of date every other PCT figure is measured against. ' +
      'Each KPI carries its own unit (usd, idr, count, days, percent) and status; a KPI PCT cannot compute under ' +
      'the filter comes back status "unavailable" with value null - report it as not available, never as zero. ' +
      'Money KPIs are in USD with the IDR figure beside them where PCT has one. ' +
      'With no year, figures cover ALL years in the dataset; the PCT dashboard defaults to the as-of year.',
    `Returns ${HEADLINE_KPIS.length} KPIs.`,
  ),
  inputShape: overviewShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const [dataset, kpi] = await Promise.all([
      datasetHeader(calls),
      pctGet<KpiResponse>(pctRoutes.kpi.path, { ids: HEADLINE_KPIS.join(','), ...filterParams(params) }, calls),
    ]);

    const kpis = (kpi.kpis ?? []).map((k) => {
      const out: Record<string, unknown> = {
        id: k.kpiId ?? null,
        title: k.title ?? null,
        status: k.status ?? null,
        value: k.value ?? null,
        unit: k.unit ?? null,
        currency_basis: k.currencyBasis ?? null,
        sample_size: k.sampleSize ?? null,
        status_reason: k.statusReason ?? null,
      };
      const detail = k.detail ?? null;
      if (detail !== null && 'value_idr' in detail) out.value_idr = detail.value_idr ?? null;
      if (detail !== null) {
        const chips: Record<string, unknown> = {};
        for (const c of ['chip_emergency', 'chip_urgent', 'chip_standard']) if (c in detail) chips[c.slice(5)] = detail[c] ?? null;
        if (Object.keys(chips).length > 0) out.by_priority = chips;
      }
      // drillToken is deliberately dropped: it is bound to the gateway's own PCT session.
      return out;
    });
    const served = new Set(kpis.map((k) => k.id));

    return {
      data: {
        dataset: {
          as_of_date: dataset.asOfDate ?? null,
          version_id: dataset.datasetVersionId ?? null,
          published_at: dataset.publishedAt ?? null,
          freshness: dataset.freshnessState ?? null,
          time_freshness: dataset.timeFreshness ?? null,
          validation: dataset.validationSummary ?? null,
          active_caveats: (dataset.activeCaveats ?? []).map((c) => ({ rule: c.ruleId ?? null, message: c.message ?? null })),
        },
        applied_filters: appliedFilter(params),
        computed: kpi.computed ?? null,
        kpis,
        kpis_not_served: HEADLINE_KPIS.filter((id) => !served.has(id)),
        freshness_note:
          'PCT is a nightly snapshot of SAP. Every figure is as of dataset.as_of_date, not today; "ageing" or ' +
          '"stale" freshness means the snapshot is older than PCT\'s own thresholds - say so when quoting.',
        null_note: NULL_NOTE,
      },
      units:
        'Per KPI, in its own unit field: money KPIs in USD (unit usd) with value_idr in IDR beside them; counts, days, ' +
        'percent and ratio as labelled. currency_basis says how PCT converted.',
      rowCount: kpis.length,
      truncated: false,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
    };
  },
};

// ---------------------------------------------------------------------------
// pct_open_items
// ---------------------------------------------------------------------------

interface StageCard {
  key?: string;
  name?: string;
  sub?: string;
  count?: number;
  bands?: number[];
  pastSla?: number;
  overLate?: number;
  oldest?: number | null;
  emergency?: number;
  urgent?: number;
  standard?: number;
  prioUnset?: number;
  detailFilter?: Record<string, string>;
  docs?: number;
  docUnit?: 'PR' | 'PO';
}

interface MoneyCard {
  count?: number;
  valueIdr?: number | null;
  note?: string;
}

interface OpenItemsSummary {
  asOfDate?: string;
  pastSlaDays?: number;
  lateDays?: number;
  bands?: Array<{ key?: string; label?: string }>;
  stages?: StageCard[];
  categories?: Array<{ desk?: string; label?: string; open?: number; overLate?: number; oldest?: number | null; bands?: number[] }>;
  money?: { deliveredNotInvoiced?: MoneyCard; invoicedNotPaid?: MoneyCard };
  totalOpen?: number;
  totalPastSla?: number;
  totalPrs?: number;
  totalPos?: number;
  prFollowup?: Array<{ key?: string; label?: string; lines?: number; prs?: number }>;
  prBlanket?: { lines?: number; prs?: number };
  filterIgnored?: string[];
}

export async function openItemsSummary(params: Parameters<typeof filterParams>[0], calls: PctCallRecord[]): Promise<OpenItemsSummary> {
  // scope=open: the open backlog. Without it a PCT of 11 Dec 2026 or later
  // also returns a Completed (GR) stage and completed lines; an older PCT
  // ignores the parameter, so the answer is the same either way.
  return pctGet<OpenItemsSummary>(pctRoutes.openItemsSummary.path, { ...filterParams(params), scope: 'open' }, calls);
}

function bandsByLabel(summary: OpenItemsSummary, counts: number[] | undefined): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  (summary.bands ?? []).forEach((b, i) => {
    out[b.label ?? b.key ?? `band_${i}`] = counts?.[i] ?? null;
  });
  return out;
}

export function projectStage(summary: OpenItemsSummary, s: StageCard): Record<string, unknown> {
  return {
    key: s.key ?? null,
    name: s.name ?? null,
    status: s.detailFilter?.status ?? null,
    paid_state: s.detailFilter?.paidState ?? null,
    lines: s.count ?? null,
    documents: s.docs ?? null,
    document_unit: s.docUnit ?? null,
    oldest_days: s.oldest ?? null,
    past_sla_lines: s.pastSla ?? null,
    over_late_lines: s.overLate ?? null,
    aging: bandsByLabel(summary, s.bands),
    by_priority: {
      emergency: s.emergency ?? null,
      urgent: s.urgent ?? null,
      standard_or_planned: s.standard ?? null,
      no_priority: s.prioUnset ?? null,
    },
  };
}

const openItemsShape = {
  ...filterShape,
  top_categories: z
    .number()
    .int()
    .min(0)
    .max(20)
    .default(8)
    .describe('How many material categories of the backlog-by-category table to include (0-20).'),
};

export const pctOpenItems: ToolDefinition<typeof openItemsShape> = {
  name: 'pct_open_items',
  title: 'PCT open items: stages, aging and PR follow-up',
  cap: 20,
  description: describePct(
    'The PCT Open Items page: every open purchasing line by stage - PR not approved, PR approved with no PO, PO ' +
      'pending approval, PO on hold, PO not delivered (split by down-payment state) and partially delivered - with ' +
      'line and document counts, the oldest age, lines past the 15-day SLA and past 150 days, the aging bands, and ' +
      'the priority mix; the totals; delivered-not-invoiced and invoiced-not-paid (IDR); the backlog by material ' +
      'category; and the procurement team\'s PR follow-up status (Need Info, On hold, Proceed, no status) and blanket ' +
      'PRs for the outstanding PR lines. Every count is PCT\'s own. ' +
      'Ages are in days to the dataset as-of date, not to today. Lines are PR item x PO line, so "lines" and ' +
      '"documents" (distinct PRs or POs) are different counts - say which you quote. ' +
      'filter_ignored lists any filter PCT could not apply here; if it is not empty, the figures cover MORE than ' +
      'the filter says.',
    'Returns at most 20 categories.',
  ),
  inputShape: openItemsShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const s = await openItemsSummary(params, calls);

    const followupServed = Array.isArray(s.prFollowup);
    const blanketServed = s.prBlanket !== undefined && s.prBlanket !== null;
    const categories = (s.categories ?? []).slice(0, params.top_categories).map((c) => ({
      category: c.label ?? c.desk ?? null,
      open_lines: c.open ?? null,
      over_late_lines: c.overLate ?? null,
      oldest_days: c.oldest ?? null,
      aging: bandsByLabel(s, c.bands),
    }));
    const money = (m: MoneyCard | undefined) =>
      m === undefined ? null : { lines: m.count ?? null, value_idr: m.valueIdr ?? null, note: m.note ?? null };

    const data: Record<string, unknown> = {
      dataset_as_of: s.asOfDate ?? null,
      applied_filters: appliedFilter(params),
      filter_ignored: s.filterIgnored ?? [],
      past_sla_days: s.pastSlaDays ?? null,
      late_days: s.lateDays ?? null,
      totals: {
        open_lines: s.totalOpen ?? null,
        past_sla_lines: s.totalPastSla ?? null,
        open_prs: s.totalPrs ?? null,
        open_pos: s.totalPos ?? null,
      },
      stages: (s.stages ?? []).map((st) => projectStage(s, st)),
      pr_followup: followupServed
        ? (s.prFollowup ?? []).map((f) => ({ key: f.key ?? null, label: f.label ?? null, lines: f.lines ?? null, prs: f.prs ?? null }))
        : null,
      pr_blanket: blanketServed ? { lines: s.prBlanket?.lines ?? null, prs: s.prBlanket?.prs ?? null } : null,
      money: {
        delivered_not_invoiced: money(s.money?.deliveredNotInvoiced),
        invoiced_not_paid: money(s.money?.invoicedNotPaid),
      },
      top_categories: categories,
      null_note: NULL_NOTE,
    };
    if (!followupServed || !blanketServed) {
      data.version_note =
        'This PCT version does not serve the PR follow-up / blanket breakdown (added to PCT on 11 Dec 2026), so ' +
        'pr_followup and pr_blanket are not served - they are unknown here, not zero.';
    }

    const totalCategories = (s.categories ?? []).length;
    return {
      data,
      units: 'Counts of lines (PR item x PO line) and documents; ages in days to the dataset as-of date; money in IDR.',
      rowCount: categories.length,
      truncated: totalCategories > categories.length,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
      nextStep:
        totalCategories > categories.length
          ? 'Only the category table is shortened (raise top_categories for more). The stage counts and totals are PCT\'s own and complete.'
          : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// pct_reference
// ---------------------------------------------------------------------------

const STATUS_MEANING: Record<(typeof PCT_STATUSES)[number], string> = {
  'PR-Deleted': 'The PR item was deleted in SAP. Excluded from every count unless asked for.',
  'Unapproved PR': 'PR item not yet released (approved) in SAP. Open stage "PR not approved".',
  'PR Approved-No PO': 'PR released, no PO created against it yet. Open stage "PR approved, no PO".',
  'PO-Deleted': 'The PO line was deleted in SAP.',
  'HOLD PO': 'PO on hold in SAP. Open stage "PO on hold".',
  'PO-Not Approved': 'PO created but not yet released (approved). Open stage "PO pending approval".',
  'PO-No GR': 'PO released, nothing received yet (no goods receipt). Open stage "PO not delivered".',
  'Partially Delivered': 'PO released, part of the quantity received. Open stage "Partially delivered".',
  Delivered: 'The ordered quantity has been received. Closed.',
  'Fully Reversed': 'Every goods receipt on the line was reversed. Not open.',
};

interface FiltersResponse {
  company?: Array<{ value?: string; label?: string }>;
  plant?: Array<{ value?: string; label?: string; companies?: string[] }>;
  purchOrg?: Array<{ value?: string; label?: string }>;
  monthKey?: Array<{ value?: string; label?: string }>;
  year?: Array<{ value?: string; label?: string }>;
  spendCategory?: Array<{ value?: string; label?: string }>;
}

const referenceShape = {
  include_filter_options: z
    .boolean()
    .default(true)
    .describe('Also read PCT\'s live filter options (companies, plants, purchasing orgs, months, years, spend categories).'),
};

export const pctReference: ToolDefinition<typeof referenceShape> = {
  name: 'pct_reference',
  title: 'PCT vocabulary: statuses, stages, segments and filter values',
  cap: 500,
  description: describePct(
    'What PCT\'s words mean, and which filter values exist: the ten line statuses and which six count as open, ' +
      'the Open Items stages, the aging bands and the 15-day SLA, the segments (procurement vs project), the ' +
      'priorities, the PR follow-up statuses, and - live from PCT - the company, plant, purchasing-org, month, ' +
      'year and spend-category values. CALL THIS before filtering by a code you have not seen in a PCT result: ' +
      'PCT matches codes exactly, and an unrecognised value returns an empty result, not an error.',
    'Returns at most 500 filter values per list.',
  ),
  inputShape: referenceShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    let options: Record<string, unknown> | null = null;
    if (params.include_filter_options) {
      const f = await pctGet<FiltersResponse>(pctRoutes.filters.path, {}, calls);
      const vals = (xs: Array<{ value?: string; label?: string }> | undefined) =>
        (xs ?? []).slice(0, 500).map((x) => ({ value: x.value ?? null, label: x.label ?? null }));
      options = {
        company: vals(f.company),
        plant: (f.plant ?? []).slice(0, 500).map((x) => ({ value: x.value ?? null, label: x.label ?? null, companies: x.companies ?? [] })),
        purch_org: vals(f.purchOrg),
        month: vals(f.monthKey),
        year: vals(f.year),
        spend_category: vals(f.spendCategory),
      };
    }

    return {
      data: {
        statuses: PCT_STATUSES.map((s) => ({ status: s, meaning: STATUS_MEANING[s], open: (PCT_OPEN_STATUSES as readonly string[]).includes(s) })),
        open_statuses: [...PCT_OPEN_STATUSES],
        grain:
          'A PCT line is one PR item x one linked PO line (orders without a PR included). "Lines" and "documents" ' +
          '(distinct PRs or POs) are different counts.',
        age:
          'Age in days = dataset as-of date minus the PO date, or minus the PR date when there is no PO. Past SLA = ' +
          'older than 15 days; badly late = older than 150 days.',
        age_bands: ['< 7 d', '8-30 d', '31-60 d', '61-90 d', '91-150 d', '> 150 d', 'past-sla (> 15 d)'],
        segments: [
          { value: 'procurement', meaning: 'Everything outside the project purchasing orgs.' },
          { value: 'project', meaning: 'The project purchasing orgs - PCT rule segments.project_purch_orgs, PRO2 and PRO3 by default.' },
        ],
        priorities: ['01-Emergency', '02-Urgent', '03-Standard', '04-Planned'],
        pr_followup_statuses: [
          { key: 'need_info', label: 'Need Info' },
          { key: 'on_hold', label: 'On hold' },
          { key: 'proceed', label: 'Proceed' },
          { key: 'none', label: 'No status' },
        ],
        on_time_delivery:
          'Vendor on-time = goods receipt on or before the PO delivery date plus PCT\'s late tolerance (days, a PCT ' +
          'rule). Only lines with both dates count; STO and deleted lines are excluded.',
        vendor_type: 'Local vendors have codes starting LN, import vendors IN; intercompany codes are neither.',
        filter_options: options,
      },
      units: null,
      rowCount: options === null ? 0 : Object.values(options).reduce((n: number, xs) => n + (xs as unknown[]).length, 0),
      truncated: false,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
    };
  },
};
