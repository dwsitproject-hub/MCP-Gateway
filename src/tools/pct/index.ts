/**
 * Procurement Control Tower tools.
 *
 * Registered separately from the KLIP, JPS and knowledge families, for the same reason
 * they are separate from each other: the read-only guarantee is stated per family. These
 * are read-only toward PCT and the adapter cannot emit anything but the declared GETs and
 * the login - see adapters/pct/client.ts.
 *
 * EMPTY when PCT is not configured, like JPS: a tool that cannot reach its upstream is not
 * advertised, so its absence reads as absence rather than as a broken tool.
 */
import { pctConfigured } from './../../adapters/pct/client.js';
import type { InputShape, ToolDefinition } from './../klip/types.js';
import { pctOverview, pctOpenItems, pctReference } from './summary.js';
import { pctPendingApprovals, pctPoStatus, pctSearchLines, pctUpcomingDeliveries } from './lines.js';
import { pctVendorPerformance } from './vendors.js';

/** Every pct tool, whether or not this deployment can reach PCT. */
export const allPctTools: ReadonlyArray<ToolDefinition<InputShape>> = [
  pctOverview as unknown as ToolDefinition<InputShape>,
  pctOpenItems as unknown as ToolDefinition<InputShape>,
  pctPendingApprovals as unknown as ToolDefinition<InputShape>,
  pctSearchLines as unknown as ToolDefinition<InputShape>,
  pctPoStatus as unknown as ToolDefinition<InputShape>,
  pctVendorPerformance as unknown as ToolDefinition<InputShape>,
  pctUpcomingDeliveries as unknown as ToolDefinition<InputShape>,
  pctReference as unknown as ToolDefinition<InputShape>,
];

/** What this deployment actually exposes. */
export const pctTools: ReadonlyArray<ToolDefinition<InputShape>> = pctConfigured() ? allPctTools : [];

export const pctToolNames: readonly string[] = pctTools.map((t) => t.name);
