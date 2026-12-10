/**
 * pct_pending_approvals, pct_search_lines, pct_po_status, pct_upcoming_deliveries - the
 * line-level PCT tools. All read /api/v1/detail, PCT's Detail table.
 *
 * /detail REJECTS UNKNOWN PARAMETERS. Every request below is built from an explicit list
 * of PCT's own names (routes.ts), never by forwarding a caller's object, so a global-filter
 * key /detail does not take (scope, lifecycle, vendorType) cannot turn a question into 400.
 */
import { z } from 'zod';
import { pctGet, type PctCallRecord } from './../../adapters/pct/session.js';
import { pctErrors } from './../../adapters/pct/client.js';
import { pctRoutes } from './../../adapters/pct/routes.js';
import type { ToolDefinition, ToolOutcome } from './../klip/types.js';
import {
  LINE_UNITS,
  NULL_NOTE,
  PCT_STATUSES,
  appliedFilter,
  describePct,
  filterParams,
  filterShape,
  projectLine,
  requirePct,
  sumOrNull,
  wibToday,
  type DetailPage,
  type DetailRow,
} from './common.js';
import { openItemsSummary, projectStage } from './summary.js';

/** PCT's own page maximum. */
const PAGE = 1000;

// ---------------------------------------------------------------------------
// pct_pending_approvals
// ---------------------------------------------------------------------------

/** Lines read per kind to build the oldest-first document list. */
const APPROVAL_LINES = 500;
const APPROVAL_CAP = 25;

interface DocAcc {
  no: string;
  lines: DetailRow[];
}

function groupByDocument(rows: DetailRow[], key: 'prNo' | 'poNo'): DocAcc[] {
  const docs = new Map<string, DocAcc>();
  for (const r of rows) {
    const no = r[key];
    if (no === null || no === undefined) continue;
    const id = String(no);
    const doc = docs.get(id) ?? { no: id, lines: [] };
    doc.lines.push(r);
    docs.set(id, doc);
  }
  // Map keeps insertion order, and the rows arrive oldest first.
  return [...docs.values()];
}

const uniq = (xs: unknown[]): string[] => [...new Set(xs.filter((x) => x !== null && x !== undefined && x !== '').map(String))];

/** One value per real line: a PO line split over several PR items appears once per PR item. */
function lineValues(lines: DetailRow[], keyOf: (r: DetailRow) => string, valueKey: string): unknown[] {
  const seen = new Map<string, unknown>();
  for (const r of lines) if (!seen.has(keyOf(r))) seen.set(keyOf(r), r[valueKey] ?? null);
  return [...seen.values()];
}

const approvalsShape = {
  kind: z.enum(['both', 'pr', 'po']).default('both').describe('Unapproved PRs, POs awaiting approval, or both.'),
  include_hold: z.boolean().default(false).describe('Also list POs on hold (status HOLD PO) with the POs awaiting approval.'),
  limit: z.number().int().min(1).max(APPROVAL_CAP).default(10).describe(`Documents to list per kind, oldest first (max ${APPROVAL_CAP}).`),
  ...filterShape,
};

export const pctPendingApprovals: ToolDefinition<typeof approvalsShape> = {
  name: 'pct_pending_approvals',
  title: 'PCT unapproved PRs and POs, oldest first',
  cap: APPROVAL_CAP,
  description: describePct(
    'Purchase requisitions not yet approved (status "Unapproved PR") and purchase orders awaiting approval ' +
      '("PO-Not Approved", optionally "HOLD PO"), OLDEST FIRST, one entry per document: its age in days, how many ' +
      'lines, the next approver(s) SAP names, plant, requisitioner, creator, and for a PO its vendor and value. ' +
      'The totals (lines, documents, oldest, past-SLA, priority mix) are PCT\'s own Open Items figures and are ' +
      'complete; only the document list is bounded. Ages are in days to the dataset as-of date. ' +
      'A document value is null when any of its lines has no IDR value in PCT - never the sum of the others.',
    `Returns at most ${APPROVAL_CAP} documents per kind.`,
  ),
  inputShape: approvalsShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const filters = filterParams(params);
    const wantPr = params.kind !== 'po';
    const wantPo = params.kind !== 'pr';
    const poStatuses = params.include_hold ? ['PO-Not Approved', 'HOLD PO'] : ['PO-Not Approved'];

    const detail = (status: string) =>
      pctGet<DetailPage>(pctRoutes.detail.path, { ...filters, status, sort: 'ageDays', dir: 'desc', limit: APPROVAL_LINES }, calls);

    const [summary, prPage, poPage] = await Promise.all([
      openItemsSummary(params, calls),
      wantPr ? detail('Unapproved PR') : Promise.resolve(undefined),
      wantPo ? detail(poStatuses.join(',')) : Promise.resolve(undefined),
    ]);
    const stage = (key: string) => (summary.stages ?? []).find((s) => s.key === key);

    let rowCount = 0;
    let truncated = false;
    const data: Record<string, unknown> = {
      dataset_as_of: summary.asOfDate ?? prPage?.asOfDate ?? poPage?.asOfDate ?? null,
      applied_filters: appliedFilter(params),
    };

    if (prPage !== undefined) {
      const rows = prPage.rows ?? [];
      const docs = groupByDocument(rows, 'prNo');
      const listed = docs.slice(0, params.limit).map((d) => {
        const first = d.lines[0] as DetailRow;
        const ages = d.lines.map((l) => l.ageDays).filter((a): a is number => typeof a === 'number');
        return {
          pr_no: d.no,
          lines: d.lines.length,
          age_days: ages.length === 0 ? null : Math.max(...ages),
          pr_date: first.reqDate ?? null,
          next_approver: uniq(d.lines.map((l) => l.prNextApprover)),
          plant: uniq(d.lines.map((l) => l.plant)),
          requisitioner: uniq(d.lines.map((l) => l.requisitioner)),
          created_by: uniq(d.lines.map((l) => l.prCreatedBy)),
          followup: first.prFollowup ?? null,
          blanket: first.prBlanket ?? null,
          value_idr: sumOrNull(lineValues(d.lines, (r) => `${String(r.prNo)}|${String(r.prItem)}`, 'prValueIdr')),
        };
      });
      const card = stage('pr_not_approved');
      data.prs = {
        status: 'Unapproved PR',
        ...(card === undefined ? { total_lines: null, total_documents: null } : pickTotals(projectStage(summary, card))),
        lines_read: rows.length,
        oldest_first: listed,
      };
      rowCount += listed.length;
      truncated ||= docs.length > listed.length || (prPage.totalCount ?? rows.length) > rows.length;
    }

    if (poPage !== undefined) {
      const rows = poPage.rows ?? [];
      const docs = groupByDocument(rows, 'poNo');
      const listed = docs.slice(0, params.limit).map((d) => {
        const first = d.lines[0] as DetailRow;
        const ages = d.lines.map((l) => l.ageDays).filter((a): a is number => typeof a === 'number');
        return {
          po_no: d.no,
          status: uniq(d.lines.map((l) => l.status)),
          lines: d.lines.length,
          age_days: ages.length === 0 ? null : Math.max(...ages),
          po_date: first.poDate ?? null,
          vendor_code: first.vendorCode ?? null,
          vendor_name: first.supplier ?? null,
          next_approver: uniq(d.lines.map((l) => l.poNextApprover)),
          plant: uniq(d.lines.map((l) => l.plant)),
          created_by: uniq(d.lines.map((l) => l.poCreatedBy)),
          currency: uniq(d.lines.map((l) => l.currencyCode)),
          value_idr: sumOrNull(lineValues(d.lines, (r) => `${String(r.poNo)}|${String(r.poItem)}|${String(r.poSplit)}`, 'poValueIdr')),
        };
      });
      const cards = ['po_pending_approval', ...(params.include_hold ? ['po_hold'] : [])].map(stage);
      data.pos = {
        status: poStatuses,
        ...(cards.some((c) => c === undefined)
          ? { total_lines: null, total_documents: null }
          : cards.length === 1
            ? pickTotals(projectStage(summary, cards[0] as NonNullable<(typeof cards)[0]>))
            : { by_stage: cards.map((c) => pickTotals(projectStage(summary, c as NonNullable<typeof c>))) }),
        lines_read: rows.length,
        oldest_first: listed,
      };
      rowCount += listed.length;
      truncated ||= docs.length > listed.length || (poPage.totalCount ?? rows.length) > rows.length;
    }

    data.value_note =
      'value_idr is the sum of PCT\'s own IDR line values for the document, computed here; null when any line has ' +
      'no IDR value. lines counts the lines read, which can be fewer than the document has when lines_read hit its bound.';
    data.null_note = NULL_NOTE;

    return {
      data,
      units: 'Ages in days to the dataset as-of date; counts of lines and documents; value_idr in IDR.',
      rowCount,
      truncated,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
      nextStep: truncated
        ? 'Only the oldest_first lists are bounded. total_lines and total_documents are PCT\'s own Open Items counts and ' +
          'are complete - quote those for "how many", and the list for "which are oldest".'
        : undefined,
    };
  },
};

function pickTotals(stage: Record<string, unknown>): Record<string, unknown> {
  return {
    stage: stage.key,
    total_lines: stage.lines,
    total_documents: stage.documents,
    oldest_days: stage.oldest_days,
    past_sla_lines: stage.past_sla_lines,
    over_late_lines: stage.over_late_lines,
    by_priority: stage.by_priority,
  };
}

// ---------------------------------------------------------------------------
// pct_search_lines
// ---------------------------------------------------------------------------

const SEARCH_CAP = 50;

const SORTABLE = [
  'ageDays', 'reqDate', 'poDate', 'poDeliveryDate', 'grDate', 'prNo', 'poNo', 'status', 'supplier', 'vendorCode',
  'poValueIdr', 'prValueIdr', 'netOrderValueUsd', 'unrelDays',
] as const;

const searchShape = {
  q: z
    .string()
    .min(2)
    .max(100)
    .optional()
    .describe('Free text, matched as a SUBSTRING of PR number, PO number, descriptions, vendor name or code, plant and WBS.'),
  status: z.array(z.enum(PCT_STATUSES)).min(1).max(10).optional().describe('Line status(es). See pct_reference.'),
  ...filterShape,
  priority: z.array(z.enum(['01-Emergency', '02-Urgent', '03-Standard', '04-Planned'])).min(1).max(4).optional(),
  followup: z.array(z.enum(['need_info', 'on_hold', 'proceed', 'none'])).min(1).max(4).optional().describe('PR follow-up status (procurement team).'),
  blanket: z.enum(['yes', 'no']).optional().describe('Blanket PRs only, or none.'),
  age_band: z
    .enum(['<7', '8-30', '31-60', '61-90', '91-150', '>150', 'past-sla'])
    .optional()
    .describe('Age band in days to the dataset as-of date; past-sla = older than 15 days.'),
  only_open: z.boolean().optional().describe('Only the six open statuses.'),
  exclude_sto: z.boolean().optional().describe('Leave out stock-transport (STO) lines.'),
  include_deleted: z.boolean().optional().describe('Include deleted PR lines (excluded by default).'),
  sort: z.enum(SORTABLE).optional().describe('Sort column (PCT\'s own key). Nulls sort last either way.'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  limit: z.number().int().min(1).max(SEARCH_CAP).default(20).describe(`Lines to return (max ${SEARCH_CAP}).`),
  offset: z.number().int().min(0).max(1_000_000).default(0).describe('Skip this many lines, to page through a result.'),
};

export const pctSearchLines: ToolDefinition<typeof searchShape> = {
  name: 'pct_search_lines',
  title: 'Search PCT purchasing lines (the Detail table)',
  cap: SEARCH_CAP,
  description: describePct(
    'Search PCT\'s Detail table - one line per PR item x linked PO line - by free text, status, plant, company, ' +
      'purchasing org, year, segment, priority, PR follow-up status, blanket, age band and more, with PCT\'s total ' +
      'count of matching lines. Each line carries PR and PO numbers, status, description, vendor, dates (PR, PO, ' +
      'delivery, goods receipt), age, quantities with their units, values (document currency, IDR, USD), next ' +
      'approvers, requisitioner and creators. ' +
      'Use it to LIST or LOOK UP lines; use pct_overview and pct_open_items for totals - a page of lines is a sample ' +
      'and must never be summed into a total. When total_matching_lines exceeds the lines shown, the result is ' +
      'truncated: say so, and narrow the filter or page with offset.',
    `Returns at most ${SEARCH_CAP} lines.`,
  ),
  inputShape: searchShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const flag = (b: boolean | undefined) => (b === true ? 'true' : undefined);
    const page = await pctGet<DetailPage>(
      pctRoutes.detail.path,
      {
        ...filterParams(params),
        q: params.q,
        status: params.status?.join(','),
        priority: params.priority?.join(','),
        followup: params.followup?.join(','),
        blanket: params.blanket,
        ageBand: params.age_band,
        onlyOpen: flag(params.only_open),
        excludeSto: flag(params.exclude_sto),
        includeDeleted: flag(params.include_deleted),
        sort: params.sort,
        dir: params.sort === undefined ? undefined : params.dir,
        limit: params.limit,
        cursor: params.offset > 0 ? params.offset : undefined,
      },
      calls,
    );
    const rows = page.rows ?? [];
    const total = page.totalCount ?? null;
    const lines = rows.map(projectLine);

    return {
      data: {
        dataset_as_of: page.asOfDate ?? null,
        applied_filters: {
          ...appliedFilter(params),
          ...(params.q === undefined ? {} : { q: params.q }),
          ...(params.status === undefined ? {} : { status: params.status }),
        },
        total_matching_lines: total,
        offset: params.offset,
        rows_shown: lines.length,
        lines,
        null_note: NULL_NOTE,
      },
      units: LINE_UNITS,
      rowCount: lines.length,
      truncated: total === null ? page.nextCursor !== null && page.nextCursor !== undefined : params.offset + lines.length < total,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
      nextStep:
        total !== null && params.offset + lines.length < total
          ? `These are ${lines.length} of ${total} matching lines. total_matching_lines is PCT's own count; do not total the ` +
            'listed lines. Narrow the filter, or page with offset.'
          : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// pct_po_status
// ---------------------------------------------------------------------------

const STATUS_CAP = 50;

const poStatusShape = {
  number: z
    .string()
    .regex(/^[A-Za-z0-9_-]{3,30}$/, 'a PR or PO number: letters, digits, - and _ only')
    .describe('One PR number or PO number, exactly as SAP shows it, e.g. "4500012345" or "10012345".'),
};

export const pctPoStatus: ToolDefinition<typeof poStatusShape> = {
  name: 'pct_po_status',
  title: 'PCT status of one PO or PR',
  cap: STATUS_CAP,
  description: describePct(
    'Everything PCT holds on ONE purchase order or purchase requisition, by its number: every line with its status ' +
      '(not approved, no PO, awaiting approval, on hold, not delivered, partially delivered, delivered, reversed, ' +
      'deleted), dates (PR, PO, delivery, goods receipt), age, quantities, received quantity, values, vendor, next ' +
      'approvers, requisitioner and PR follow-up status. The number is matched EXACTLY against PR and PO numbers; ' +
      'deleted lines are included and labelled. An unknown number is reported as not found in PCT\'s dataset as of ' +
      'its date - which can also mean it was created after that snapshot.',
    `Returns at most ${STATUS_CAP} lines.`,
  ),
  inputShape: poStatusShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const n = params.number;
    // q is a SUBSTRING search in PCT, so 1000001 also finds 11000001: filter exactly here.
    const page = await pctGet<DetailPage>(pctRoutes.detail.path, { q: n, includeDeleted: 'true', limit: PAGE }, calls);
    const rows = (page.rows ?? []).filter((r) => String(r.prNo ?? '') === n || String(r.poNo ?? '') === n);
    if (rows.length === 0) {
      throw pctErrors.notFound(
        `No PR or PO numbered "${n}" is in PCT's dataset as of ${page.asOfDate ?? 'its latest date'}, within the ` +
          'service account\'s scope. A document created after that snapshot appears from the next one.',
      );
    }

    const asPr = rows.some((r) => String(r.prNo ?? '') === n);
    const asPo = rows.some((r) => String(r.poNo ?? '') === n);
    const statusCounts: Record<string, number> = {};
    for (const r of rows) {
      const s = String(r.status ?? 'unknown');
      statusCounts[s] = (statusCounts[s] ?? 0) + 1;
    }
    const lines = rows.slice(0, STATUS_CAP).map(projectLine);
    // Exact matches beyond the page bound are possible only if q matched > 1000 lines.
    const possiblyMore = (page.totalCount ?? 0) > (page.rows ?? []).length;

    return {
      data: {
        number: n,
        matched_as: asPr && asPo ? 'PR and PO' : asPr ? 'PR' : 'PO',
        dataset_as_of: page.asOfDate ?? null,
        line_count: rows.length,
        status_counts: statusCounts,
        purchase_orders: uniq(rows.map((r) => r.poNo)),
        requisitions: uniq(rows.map((r) => r.prNo)),
        lines,
        null_note: NULL_NOTE,
      },
      units: LINE_UNITS,
      rowCount: lines.length,
      truncated: rows.length > lines.length || possiblyMore,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
    };
  },
};

// ---------------------------------------------------------------------------
// pct_upcoming_deliveries
// ---------------------------------------------------------------------------

const DELIVERY_CAP = 50;
/** Pages of 1,000 walked from the latest delivery date down: 5,000 open lines. */
const DELIVERY_MAX_PAGES = 5;

const deliveriesShape = {
  days: z.number().int().min(1).max(90).default(14).describe('Window length: today (WIB) to today + days.'),
  q: z.string().min(2).max(100).optional().describe('Free text, e.g. a vendor name or code, matched as a substring.'),
  ...filterShape,
  limit: z.number().int().min(1).max(DELIVERY_CAP).default(25).describe(`Lines to list, soonest first (max ${DELIVERY_CAP}).`),
};

export const pctUpcomingDeliveries: ToolDefinition<typeof deliveriesShape> = {
  name: 'pct_upcoming_deliveries',
  title: 'PCT open PO lines due in the next N days',
  cap: DELIVERY_CAP,
  description: describePct(
    'Open PO lines (status "PO-No GR" or "Partially Delivered", STO excluded) whose PO delivery date falls between ' +
      'today and today + days (WIB), soonest first: PO, vendor, material, quantity ordered and received, delivery ' +
      'date, plant and value; with the count of lines, POs and vendors in the window. Lines already past their ' +
      'delivery date are NOT included - those are overdue, a different question (pct_search_lines with ' +
      'sort poDeliveryDate). Open/received is as of the dataset date, so a line due today may have been received ' +
      'since. PCT has no delivery-date filter, so the gateway walks the open lines from the latest date down; if ' +
      'that walk hits its bound before reaching today the result is truncated and says so.',
    `Returns at most ${DELIVERY_CAP} lines.`,
  ),
  inputShape: deliveriesShape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const from = wibToday(0);
    const to = wibToday(params.days);

    const inWindow: DetailRow[] = [];
    let asOfDate: string | null = null;
    let pages = 0;
    let reachedToday = false;
    let cursor: number | undefined;
    // Descending, so the walk ends where dates drop below today. Past-due lines (usually
    // the bulk of an open backlog) are never read, and undated lines sort last.
    while (pages < DELIVERY_MAX_PAGES && !reachedToday) {
      const page = await pctGet<DetailPage>(
        pctRoutes.detail.path,
        {
          ...filterParams(params),
          q: params.q,
          status: 'PO-No GR,Partially Delivered',
          excludeSto: 'true',
          sort: 'poDeliveryDate',
          dir: 'desc',
          limit: PAGE,
          cursor,
        },
        calls,
      );
      pages += 1;
      asOfDate ??= page.asOfDate ?? null;
      for (const r of page.rows ?? []) {
        const d = typeof r.poDeliveryDate === 'string' ? r.poDeliveryDate.slice(0, 10) : null;
        if (d === null || d < from) {
          reachedToday = true;
          break;
        }
        if (d <= to) inWindow.push(r);
      }
      if (page.nextCursor === null || page.nextCursor === undefined) {
        reachedToday = true;
        break;
      }
      cursor = Number(page.nextCursor);
    }

    inWindow.sort((a, b) => String(a.poDeliveryDate).localeCompare(String(b.poDeliveryDate)) || String(a.poNo).localeCompare(String(b.poNo)));
    const lines = inWindow.slice(0, params.limit).map(projectLine);
    const walkIncomplete = !reachedToday;

    return {
      data: {
        window: { from, to, days: params.days },
        dataset_as_of: asOfDate,
        applied_filters: { ...appliedFilter(params), ...(params.q === undefined ? {} : { q: params.q }) },
        lines_in_window: walkIncomplete ? null : inWindow.length,
        lines_found_so_far: walkIncomplete ? inWindow.length : undefined,
        purchase_orders: walkIncomplete ? null : uniq(inWindow.map((r) => r.poNo)).length,
        vendors: walkIncomplete ? null : uniq(inWindow.map((r) => r.vendorCode)).length,
        lines,
        computed_here:
          'The window and its counts: PCT has no delivery-date filter, so the gateway selected the lines by their ' +
          'PO delivery date. Every line value is PCT\'s own.',
        snapshot_note:
          'Open and received quantities are as of dataset_as_of. A line due today may have been received since that snapshot.',
        null_note: NULL_NOTE,
      },
      units: LINE_UNITS,
      rowCount: lines.length,
      truncated: walkIncomplete || inWindow.length > lines.length,
      asOf: new Date(),
      system: 'pct',
      klipCalls: calls,
      nextStep: walkIncomplete
        ? `More than ${DELIVERY_MAX_PAGES * PAGE} open lines are due after today, so the walk stopped before reaching ` +
          'the window and the counts are unknown. Narrow by plant, purchasing org or vendor and ask again.'
        : inWindow.length > lines.length
          ? `The counts cover the whole window; only the list shows the first ${lines.length} of ${inWindow.length} lines.`
          : undefined,
    };
  },
};
