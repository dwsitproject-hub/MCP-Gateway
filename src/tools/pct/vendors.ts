/**
 * pct_vendor_performance - Vendor 360 on-time delivery and lateness.
 *
 * Three answers from three PCT routes, chosen by the question:
 *   one vendor named      -> /entity/vendors?q= to resolve it, then /entity/vendor/:code
 *   a name matching many  -> the candidates, so a person picks (never a guess)
 *   no vendor             -> /entity/vendor-otd, PCT's own ranking
 *
 * PCT's on-time rule: receipt on or before the PO delivery date plus its late tolerance;
 * only lines with both dates count; STO and deleted lines are excluded. otdPct is PCT's.
 * The one figure computed here is late_pct in the ranking (late / (on time + late)),
 * because the OTD route sorts by it but returns only the two counts.
 */
import { z } from 'zod';
import { pctGet, type PctCallRecord } from './../../adapters/pct/session.js';
import { pctErrors } from './../../adapters/pct/client.js';
import { pctRoutes } from './../../adapters/pct/routes.js';
import type { ToolDefinition, ToolOutcome } from './../klip/types.js';
import { NULL_NOTE, appliedFilter, describePct, filterParams, filterShape, requirePct } from './common.js';

const CAP = 25;

interface VendorListRow {
  vendorCode?: string;
  vendorName?: string;
  poCount?: number;
  lineCount?: number;
  spendUsd?: number | null;
  spendIdr?: number | null;
  otdPct?: number | null;
  avgDaysLate?: number | null;
  openExposureUsd?: number | null;
  openExposureIdr?: number | null;
}

interface Vendor360 {
  asOfDate?: string;
  vendorCode?: string;
  vendorName?: string;
  bio?: Record<string, unknown>;
  deliveryAging?: Array<{ bucket?: string; count?: number }>;
  poTotals?: { lines?: number; pos?: number; valueIdr?: number | null; valueUsd?: number | null; usdComplete?: boolean };
}

interface OtdResponse {
  toleranceDays?: number | null;
  note?: string;
  vendors?: Array<{ vendorCode?: string; vendorName?: string; onTime?: number; late?: number; avgLateDays?: number | null; categories?: string[] }>;
}

const shape = {
  vendor: z
    .string()
    .min(2)
    .max(80)
    .optional()
    .describe('A vendor code (e.g. "LN100234") or part of a vendor name. Omit to rank vendors instead.'),
  sort_by: z
    .enum(['late', 'latePct', 'avgLate', 'lines'])
    .default('late')
    .describe('Ranking order when no vendor is given: most late lines, highest late share, longest average lateness, or most measured lines.'),
  vendor_type: z.enum(['local', 'import']).optional().describe('local = vendor codes starting LN, import = IN.'),
  limit: z.number().int().min(1).max(CAP).default(10).describe(`Vendors to rank (max ${CAP}).`),
  ...filterShape,
};

const b = (bio: Record<string, unknown> | undefined, k: string): unknown => bio?.[k] ?? null;

export const pctVendorPerformance: ToolDefinition<typeof shape> = {
  name: 'pct_vendor_performance',
  title: 'PCT vendor on-time delivery and lateness (Vendor 360)',
  cap: CAP,
  description: describePct(
    'Vendor delivery performance from PCT\'s Vendor 360. With a vendor (code or part of the name): its on-time ' +
      'delivery %, average days late, delivery aging (early/on-time, within tolerance, 8-14, 15-30, over 30 days ' +
      'late), spend in USD and IDR, open exposure, delivered-not-invoiced and reversal rate. If the name matches ' +
      'several vendors, the candidates are returned for a person to choose - never a guess. Without a vendor: ' +
      'PCT\'s ranking by late lines, late share, average lateness or measured lines. ' +
      'On time = received on or before the PO delivery date plus PCT\'s tolerance; only lines with both dates ' +
      'count, so otd_pct is null for a vendor with no measurable line - not 0% and not 100%.',
    `Returns at most ${CAP} vendors.`,
  ),
  inputShape: shape,

  async handler(params): Promise<ToolOutcome> {
    requirePct();
    const calls: PctCallRecord[] = [];
    const filters = { ...filterParams(params), vendorType: params.vendor_type };
    const applied = { ...appliedFilter(params), ...(params.vendor_type === undefined ? {} : { vendor_type: params.vendor_type }) };
    const base = {
      units: 'otd_pct and late_pct in percent; days late in days; spend and exposure in USD (_usd) and IDR (_idr); counts in PO lines.',
      asOf: new Date(),
      system: 'pct' as const,
      klipCalls: calls,
    };

    if (params.vendor === undefined) {
      const otd = await pctGet<OtdResponse>(pctRoutes.vendorOtd.path, { ...filters, sort: params.sort_by, limit: params.limit }, calls);
      const vendors = (otd.vendors ?? []).map((v) => {
        const onTime = typeof v.onTime === 'number' ? v.onTime : null;
        const late = typeof v.late === 'number' ? v.late : null;
        const measured = onTime === null || late === null ? null : onTime + late;
        return {
          vendor_code: v.vendorCode ?? null,
          vendor_name: v.vendorName ?? null,
          on_time_lines: onTime,
          late_lines: late,
          measured_lines: measured,
          late_pct: measured === null || measured === 0 || late === null ? null : Math.round((late / measured) * 1000) / 10,
          avg_late_days: v.avgLateDays ?? null,
          categories: v.categories ?? [],
        };
      });
      return {
        ...base,
        data: {
          mode: 'ranking',
          sort_by: params.sort_by,
          applied_filters: applied,
          tolerance_days: otd.toleranceDays ?? null,
          pct_note: otd.note ?? null,
          vendors,
          computed_here: 'measured_lines and late_pct only, from PCT\'s on-time and late counts. Everything else is PCT\'s.',
          null_note: NULL_NOTE,
        },
        rowCount: vendors.length,
        // The ranking is a top-N by design, not a truncated total.
        truncated: false,
      };
    }

    const list = await pctGet<{ asOfDate?: string; totalVendors?: number; rows?: VendorListRow[] }>(
      pctRoutes.vendors.path,
      { ...filters, q: params.vendor, limit: 10 },
      calls,
    );
    const rows = list.rows ?? [];
    const wanted = params.vendor.toLowerCase();
    const chosen = rows.find((r) => (r.vendorCode ?? '').toLowerCase() === wanted) ?? (rows.length === 1 ? rows[0] : undefined);

    if (chosen === undefined) {
      if (rows.length === 0) {
        throw pctErrors.notFound(
          `No vendor matching "${params.vendor}" has purchasing lines in PCT's dataset as of ${list.asOfDate ?? 'its latest date'} under this filter.`,
        );
      }
      const candidates = rows.slice(0, 10).map((r) => ({
        vendor_code: r.vendorCode ?? null,
        vendor_name: r.vendorName ?? null,
        lines: r.lineCount ?? null,
        otd_pct: r.otdPct ?? null,
        avg_days_late: r.avgDaysLate ?? null,
        spend_usd: r.spendUsd ?? null,
        spend_idr: r.spendIdr ?? null,
      }));
      return {
        ...base,
        data: {
          mode: 'candidates',
          query: params.vendor,
          dataset_as_of: list.asOfDate ?? null,
          applied_filters: applied,
          total_matching_vendors: list.totalVendors ?? null,
          candidates,
          note: 'Several vendors match. Ask which one is meant (or call again with the vendor_code); do not pick one.',
        },
        rowCount: candidates.length,
        truncated: (list.totalVendors ?? candidates.length) > candidates.length,
        nextStep:
          (list.totalVendors ?? candidates.length) > candidates.length
            ? 'More vendors match than are listed. Use a longer part of the name or the vendor code.'
            : undefined,
      };
    }

    const code = String(chosen.vendorCode ?? '');
    // Checked here rather than left to the guard: a code the guard refuses would be
    // audited as a GUARD_BLOCK incident when it is only an unusual vendor code.
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) {
      throw pctErrors.notFound(`Vendor 360 cannot be opened for vendor code "${code}" through this connector.`);
    }
    const v = await pctGet<Vendor360>(pctRoutes.vendor.path.replace(':code', code), filters, calls);
    const bio = v.bio;
    return {
      ...base,
      data: {
        mode: 'vendor',
        dataset_as_of: v.asOfDate ?? list.asOfDate ?? null,
        applied_filters: applied,
        vendor: {
          vendor_code: v.vendorCode ?? code,
          vendor_name: v.vendorName ?? chosen.vendorName ?? null,
          first_seen: b(bio, 'firstSeen'),
          last_seen: b(bio, 'lastSeen'),
          po_count: b(bio, 'poCount'),
          line_count: b(bio, 'lineCount'),
          spend_usd: b(bio, 'spendUsd'),
          spend_idr: b(bio, 'spendIdr'),
          otd_pct: b(bio, 'otdPct'),
          otd_caveat: b(bio, 'otdCaveat'),
          avg_days_late: b(bio, 'avgDaysLate'),
          on_time_vs_requested_pct: b(bio, 'onTimeVsRequested'),
          on_time_vs_requested_reason: b(bio, 'onTimeVsRequestedReason'),
          open_exposure_usd: b(bio, 'openExposureUsd'),
          open_exposure_idr: b(bio, 'openExposureIdr'),
          delivered_not_invoiced_usd: b(bio, 'deliveredNotInvoicedUsd'),
          delivered_not_invoiced_idr: b(bio, 'deliveredNotInvoicedIdr'),
          reversal_rate_pct: b(bio, 'reversalRatePct'),
          delivery_aging: (v.deliveryAging ?? []).map((a) => ({ bucket: a.bucket ?? null, lines: a.count ?? null })),
          po_totals: {
            lines: v.poTotals?.lines ?? null,
            pos: v.poTotals?.pos ?? null,
            value_usd: v.poTotals?.valueUsd ?? null,
            usd_complete: v.poTotals?.usdComplete ?? null,
            value_idr_of_idr_lines: v.poTotals?.valueIdr ?? null,
          },
        },
        po_totals_note:
          'po_totals.value_idr_of_idr_lines sums only the lines ordered IN IDR, unconverted - it is not the vendor\'s ' +
          'total in IDR. Use spend_idr for that. value_usd is null when a line has no USD conversion (usd_complete false).',
        null_note: NULL_NOTE,
      },
      rowCount: 1,
      truncated: false,
    };
  },
};
