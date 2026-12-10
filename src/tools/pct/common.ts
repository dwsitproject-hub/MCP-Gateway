/**
 * Shared pieces of the pct_* tools: the global-filter schema, its mapping onto PCT's own
 * parameter names, the line projection, and the read-only note.
 *
 * TWO RULES EVERY PCT TOOL KEEPS:
 *
 * 1. NULL IS NOT ZERO. PCT returns null where it cannot compute a figure (a KPI under a
 *    filter, a line with no IDR conversion, a vendor with no measurable delivery). Every
 *    projection here uses `?? null` and nothing else; a `|| 0` anywhere in this family is
 *    a defect.
 *
 * 2. AGES AND "OPEN" ARE AS OF THE DATASET, NOT TODAY. PCT is a nightly snapshot of SAP;
 *    every age is the dataset as-of date minus a document date. Each result carries
 *    dataset_as_of so a reader can tell "95 days" from "95 days as of last night".
 */
import { z } from 'zod';
import { pctConfigured, pctErrors } from './../../adapters/pct/client.js';
import { pctGet, type PctCallRecord } from './../../adapters/pct/session.js';
import { pctRoutes } from './../../adapters/pct/routes.js';

/** Appended to every pct_* description so the read-only contract is visible to the model. */
export const PCT_READ_ONLY_NOTE =
  'READ-ONLY: this tool only reads Procurement Control Tower data. It cannot create, approve, change, follow up ' +
  'or e-mail anything in PCT, SAP or Coupa, and no tool in this connector can.';

export function describePct(text: string, cap: string): string {
  return `${text.trim()} ${cap.trim()} ${PCT_READ_ONLY_NOTE}`;
}

export const PCT_STATUSES = [
  'PR-Deleted',
  'Unapproved PR',
  'PR Approved-No PO',
  'PO-Deleted',
  'HOLD PO',
  'PO-Not Approved',
  'PO-No GR',
  'Partially Delivered',
  'Delivered',
  'Fully Reversed',
] as const;

export const PCT_OPEN_STATUSES = [
  'Unapproved PR',
  'PR Approved-No PO',
  'PO-Not Approved',
  'HOLD PO',
  'PO-No GR',
  'Partially Delivered',
] as const;

const codeList = (what: string) =>
  z.array(z.string().min(1).max(40)).min(1).max(20).optional().describe(`${what}. One or more codes, exactly as pct_reference lists them.`);

/**
 * The global filter, as the PCT filter bar applies it. Names are snake_case here and
 * mapped onto PCT's own spelling in filterParams().
 */
export const filterShape = {
  year: z
    .string()
    .regex(/^\d{4}$/)
    .optional()
    .describe(
      'Calendar year, e.g. "2026" - PO date for PO lines, PR date otherwise. Omitted = ALL years. NOTE: the PCT ' +
        'dashboard defaults to the dataset as-of year, so pass it to match what a user sees on screen.',
    ),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('One month, "YYYY-MM".'),
  company: codeList('Company code(s)'),
  plant: codeList('Plant code(s), e.g. "1101"'),
  purch_org: codeList('Purchasing organisation code(s)'),
  segment: z
    .enum(['procurement', 'project'])
    .optional()
    .describe('project = the project purchasing orgs (PRO2, PRO3 by default); procurement = everything else.'),
  spend_category: z.array(z.string().min(1).max(80)).min(1).max(20).optional().describe('Spend category name(s), as pct_reference lists them.'),
};

export type FilterParams = {
  year?: string | undefined;
  month?: string | undefined;
  company?: string[] | undefined;
  plant?: string[] | undefined;
  purch_org?: string[] | undefined;
  segment?: 'procurement' | 'project' | undefined;
  spend_category?: string[] | undefined;
};

const joined = (v: string[] | undefined): string | undefined => (v === undefined ? undefined : v.join(','));

/** The filter under PCT's parameter names. Every key here is accepted by /detail too. */
export function filterParams(p: FilterParams): Record<string, string | undefined> {
  return {
    year: p.year,
    monthKey: p.month,
    company: joined(p.company),
    plant: joined(p.plant),
    purchOrg: joined(p.purch_org),
    segment: p.segment,
    spendCategory: joined(p.spend_category),
  };
}

/** What was applied, echoed in snake_case so a reader can state the filter. */
export function appliedFilter(p: FilterParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined && ['year', 'month', 'company', 'plant', 'purch_org', 'segment', 'spend_category'].includes(k)) out[k] = v;
  if (out.year === undefined && out.month === undefined) out.period = 'all years in the dataset';
  return out;
}

export function requirePct(): void {
  if (!pctConfigured()) throw pctErrors.notConfigured();
}

/** PCT's dataset header, read once per tool call. */
export interface DatasetHeader {
  datasetVersionId?: string | number | null;
  asOfDate?: string | null;
  publishedAt?: string | null;
  freshnessState?: string | null;
  timeFreshness?: string | null;
  state?: string;
  validationSummary?: Record<string, number> | null;
  activeCaveats?: Array<{ ruleId?: string; message?: string }> | null;
}

export async function datasetHeader(calls: PctCallRecord[]): Promise<DatasetHeader> {
  const d = await pctGet<DatasetHeader>(pctRoutes.datasetCurrent.path, {}, calls);
  if (d.datasetVersionId === null || d.state === 'no_data') {
    throw pctErrors.notFound('PCT has no published dataset yet, so there is no procurement data to read.');
  }
  return d;
}

/** Today's date in WIB (UTC+7), the calendar PCT's users and SAP plants work in. */
export function wibToday(offsetDays = 0): string {
  return new Date(Date.now() + 7 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** One /detail row, as PCT sends it (camelCase, every DETAIL_COLUMNS key). */
export type DetailRow = Record<string, unknown> & { flags?: string[] };

export interface DetailPage {
  datasetVersionId?: string | number;
  asOfDate?: string;
  totalCount?: number;
  rows?: DetailRow[];
  nextCursor?: string | null;
}

const v = (r: DetailRow, k: string): unknown => r[k] ?? null;

/**
 * The fields a reader needs from a line, out of PCT's ~80 columns. Values are PCT's own;
 * nothing is converted or derived. Money keeps its currency: net_order_value is in the
 * line's document currency, po_value_idr / pr_value_idr are PCT's IDR conversions (null
 * where PCT has no rate, NOT zero), net_order_value_usd is PCT's USD.
 */
export function projectLine(r: DetailRow): Record<string, unknown> {
  return {
    pr_no: v(r, 'prNo'),
    pr_item: v(r, 'prItem'),
    po_no: v(r, 'poNo'),
    po_item: v(r, 'poItem'),
    status: v(r, 'status'),
    description: r.poMatDesc ?? r.descr ?? null,
    plant: v(r, 'plant'),
    company: v(r, 'company'),
    purch_org: v(r, 'purchOrg'),
    purch_group: v(r, 'purchGroup'),
    spend_category: v(r, 'spendCategory'),
    material_category: v(r, 'matCat'),
    priority: v(r, 'pCat'),
    vendor_code: v(r, 'vendorCode'),
    vendor_name: v(r, 'supplier'),
    pr_date: v(r, 'reqDate'),
    po_date: v(r, 'poDate'),
    po_delivery_date: v(r, 'poDeliveryDate'),
    gr_date: v(r, 'grDate'),
    age_days: v(r, 'ageDays'),
    pr_qty: v(r, 'prQty'),
    pr_uom: v(r, 'uom'),
    po_qty: v(r, 'poQty'),
    po_uom: v(r, 'poUom'),
    gr_qty_total: v(r, 'grQtyTotal'),
    currency: v(r, 'currencyCode'),
    net_order_value: v(r, 'netOrderValue'),
    net_order_value_usd: v(r, 'netOrderValueUsd'),
    po_value_idr: v(r, 'poValueIdr'),
    pr_value_idr: v(r, 'prValueIdr'),
    pr_next_approver: v(r, 'prNextApprover'),
    po_next_approver: v(r, 'poNextApprover'),
    requisitioner: v(r, 'requisitioner'),
    pr_created_by: v(r, 'prCreatedBy'),
    po_created_by: v(r, 'poCreatedBy'),
    pr_followup: v(r, 'prFollowup'),
    pr_blanket: v(r, 'prBlanket'),
    flags: Array.isArray(r.flags) ? r.flags : [],
  };
}

export const LINE_UNITS =
  'Quantities in each line\'s own unit (pr_uom / po_uom). Money: net_order_value in the line\'s document currency ' +
  '(currency); po_value_idr and pr_value_idr in IDR; net_order_value_usd in USD - each as PCT converts it, null ' +
  'where PCT has no rate. Ages in days to the dataset as-of date.';

export const NULL_NOTE = 'A null figure means PCT does not hold or could not compute it - never read it as zero.';

/**
 * Sum PCT's own per-line values, or null when any line lacks one.
 *
 * A total over some lines presented as the total over all lines is the error this
 * connector exists to prevent, so one missing value makes the whole figure unknown.
 */
export function sumOrNull(values: ReadonlyArray<unknown>): number | null {
  let total = 0;
  for (const x of values) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return null;
    total += x;
  }
  return values.length === 0 ? null : total;
}
