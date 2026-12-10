/**
 * Tool definition contract (TSD Section 5.2 / Section 6).
 *
 * Layering (T-3): tools/ may import adapters/ and core/. Nothing here touches
 * http/ or the MCP transport, so a tool can be exercised in a unit test with no
 * server running.
 *
 * Every tool follows the same pipeline, enforced by the runner rather than by
 * convention: zod validate -> audit(request) -> adapter -> normalize -> cap ->
 * wrap -> audit(outcome).
 */
import type { z } from 'zod';
import type { Coverage } from './../../mcp/envelope.js';
import type { CallRecord } from './../../adapters/klip/session.js';

export interface ToolContext {
  requestId: string;
  userId: string;
  clientIp?: string | undefined;
  oauthClientId?: string | undefined;
  /**
   * Whether the caller is a gateway admin (users.is_admin), read from the database for
   * this request. Only adminOnly tools look at it.
   */
  isAdmin?: boolean | undefined;
}

export interface ToolOutcome {
  /** Tool-specific payload placed under the envelope's `data` key. */
  data: unknown;
  /** Units of any quantity in the payload, or null when there are none. */
  units: string | null;
  rowCount: number;
  truncated: boolean;
  /** When the data was read from KLIP. A cached read keeps its original timestamp. */
  asOf: Date;
  fromCache?: boolean;
  coverage?: Coverage | undefined;
  dataQuality?: Record<string, number> | undefined;
  /** KLIP endpoints actually hit, for the audit record. Paths only, never query strings. */
  klipCalls: CallRecord[];
  /**
   * Which upstream answered. Omitted means KLIP, so every existing tool is unchanged.
   *
   * The envelope's _integrity, source and environment are provenance claims, and a
   * Jetty result carrying "Data from KLIP" would be a false one - with two upstreams
   * behind one connector, this field is the only thing telling a reader which system
   * produced the number in front of them.
   */
  system?: 'klip' | 'jetty' | 'dwshub' | 'pct' | undefined;
  /**
   * Longest free-text value the envelope keeps (default 300). Raised only where the long
   * text IS the answer - a Sentinel root cause is useless cut at 300 characters.
   */
  maxFreeText?: number | undefined;
  /**
   * Set by a tool whose call CHANGED something upstream - today only
   * dwshub_set_sentinel_model. Without it the envelope says "read-only gateway path" and
   * "read-only service key", which is false for a write and would be read as a claim
   * that nothing was changed.
   */
  upstreamWrite?: true | undefined;
  /**
   * Overrides the envelope's default next_step.
   *
   * The default assumes truncated means the FIGURES are partial. That is no longer true
   * everywhere: klip_outstanding takes its total from KLIP's server-side aggregate, so a
   * bounded row sample leaves the total complete. Emitting "the figures cover only part
   * of the matching data" there would contradict the tool's own payload and teach people
   * to disregard a warning that is load-bearing elsewhere.
   */
  nextStep?: string | undefined;
}

/** A zod raw shape: the SDK converts it to the JSON Schema advertised to Claude. */
export type InputShape = Record<string, z.ZodTypeAny>;

export interface ToolDefinition<Shape extends InputShape = InputShape> {
  name: string;
  title: string;
  /** MUST state that the tool is read-only (PRD Section 8.1). */
  description: string;
  inputShape: Shape;
  /** Row cap advertised in the description and enforced before data enters context. */
  cap: number;
  /**
   * False only for the knowledge tools, which write to the GATEWAY's own
   * knowledge base (its local Postgres). Nothing anywhere writes to KLIP:
   * every tool in tools/klip is read-only and the adapter's method guard
   * blocks non-GET regardless. Defaults to true.
   */
  readOnly?: boolean;
  /**
   * Only gateway admins (users.is_admin) may see or call this tool. Pilot membership is
   * the data-access control for KLIP and JPS; the DWS Hub's production-support data is
   * admin-only in the Hub itself, so the gateway must not widen it to every pilot user.
   * Enforced twice: the tool is not advertised to others, and the runner refuses the call.
   */
  adminOnly?: boolean;
  handler: (params: z.infer<z.ZodObject<Shape>>, ctx: ToolContext) => Promise<ToolOutcome>;
}

/** Appended to every tool description so the read-only contract is visible to the model. */
export const READ_ONLY_NOTE =
  'READ-ONLY: this tool only reads KLIP data. It cannot create, update, approve or delete anything, ' +
  'and no tool in this connector can write to KLIP. (The klip_knowledge_* tools write only to the ' +
  "gateway's own curated notes, never to KLIP.)";

export function describe(text: string, cap: string): string {
  return `${text.trim()} ${cap.trim()} ${READ_ONLY_NOTE}`;
}
