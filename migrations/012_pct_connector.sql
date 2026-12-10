-- 012_pct_connector.sql
--
-- The Procurement Control Tower (PCT) joins the gateway as a read-only pct_* family
-- (decision 10 Dec 2026, with Milo's Bridge agent as its first user).
--
-- Two things change in the store:
--
--   1. capability_gaps.system accepts 'pct', so a gap Bridge or any client reports against
--      PCT is grouped under PCT rather than 'unknown'. The CHECK from 011 is replaced, not
--      added to: Postgres named it capability_gaps_system_check.
--
--   2. Curated PCT knowledge, sourced from the PCT code itself (enh-1119, 10 Dec 2026).
--      NOTHING IS PINNED. The pinned preamble is zero-sum at 2,000 characters (008 left
--      125 spare), and PCT routing already travels in the server instructions whenever
--      the pct_* tools are configured - so it is never promised to a gateway that cannot
--      honour it, the failure 007/008 describe for jetty.
--
-- Idempotent: the constraint is dropped IF EXISTS, entries upsert on slug.

BEGIN;

ALTER TABLE capability_gaps DROP CONSTRAINT IF EXISTS capability_gaps_system_check;
ALTER TABLE capability_gaps
  ADD CONSTRAINT capability_gaps_system_check CHECK (system IN ('klip', 'jetty', 'pct', 'gateway', 'unknown'));

INSERT INTO knowledge_entries
  (slug, kind, topic, title, body, tags, status, pinned, source, created_by)
VALUES
  ('pct-what-it-is', 'definition', 'pct',
   'PCT: what the Procurement Control Tower is and what its figures measure',
   'The Procurement Control Tower (PCT) is the procurement dashboard over SAP purchase requisitions (PR), purchase orders (PO) and goods receipts (GR), with Coupa sourcing and invoice data beside them. It is a NIGHTLY SNAPSHOT: every figure is as of the published dataset''s as-of date, and every age in days is that as-of date minus the PO date (or the PR date when there is no PO) - not today. A PCT line is one PR item x one linked PO line, so "lines" and "documents" (distinct PRs or POs) are different counts. It is NOT KLIP: KLIP contracts, outstanding and incoterms are a different system with no join key. Source: PCT code, branch enh-1119, 2026-12-10.',
   ARRAY['pct','procurement','what is','snapshot','as of','grain','lines','documents'],
   'verified', FALSE, 'curator', 'jerry.hakim@energi-up.com'),

  ('pct-line-statuses', 'definition', 'pct',
   'PCT: the ten line statuses and which six are open',
   'Every PCT line has one status. OPEN (the Open Items page): Unapproved PR (PR not released), PR Approved-No PO, PO-Not Approved (PO not released), HOLD PO, PO-No GR (released, nothing received), Partially Delivered. NOT OPEN: Delivered, Fully Reversed (every receipt reversed), PR-Deleted and PO-Deleted (excluded unless asked for). The Open Items page splits PO-No GR into two cards by down-payment state. Past SLA = older than 15 days; badly late = older than 150 days. Source: PCT packages/rules status.ts and openitems.ts, 2026-12-10.',
   ARRAY['pct','status','open items','unapproved','pending approval','hold','no gr','partially delivered','sla'],
   'verified', FALSE, 'curator', 'jerry.hakim@energi-up.com'),

  ('pct-money-and-nulls', 'data_caveat', 'pct',
   'PCT: currencies are kept apart, and null is never zero',
   'PCT reports money in USD (KPIs, spend) with IDR beside it, and each line in its own document currency plus PCT''s IDR and USD conversions. A conversion PCT cannot make is NULL, and a total over lines with a missing conversion is null too - PCT never treats a missing rate as zero, and neither should an answer. A KPI PCT cannot compute under a filter has status unavailable and value null. The Vendor 360 PO total in IDR sums only the lines ordered in IDR, unconverted; the vendor''s IDR spend is a separate figure. Source: PCT mart_parity.ts and entity.ts, 2026-12-10.',
   ARRAY['pct','currency','idr','usd','null','zero','conversion','fx','kpi','vendor 360'],
   'verified', FALSE, 'curator', 'jerry.hakim@energi-up.com'),

  ('pct-otd-definition', 'business_rule', 'pct',
   'PCT: how vendor on-time delivery is measured',
   'In PCT a PO line is ON TIME when its goods receipt is on or before the PO delivery date (SAP EINDT) plus PCT''s late tolerance in days (a PCT rule, shown as tolerance_days). Only lines with BOTH a receipt date and a delivery date count, and STO and deleted lines are excluded, so a vendor with no measurable line has no OTD figure - not 0% and not 100%. A separate measure, on time vs the REQUESTED (PR) delivery date, exists where PRs carry one. Source: PCT entity.ts, 2026-12-10.',
   ARRAY['pct','otd','on time','late','vendor','delivery','tolerance','performance'],
   'verified', FALSE, 'curator', 'jerry.hakim@energi-up.com'),

  ('pct-segments-and-vendor-types', 'definition', 'pct',
   'PCT: procurement vs project segment, local vs import vendors',
   'PCT''s segment filter splits purchasing by purchasing organisation: project = the orgs in PCT rule segments.project_purch_orgs (PRO2 and PRO3 by default), procurement = everything else. Vendor type is read from the vendor code: Local = codes starting LN, Import = codes starting IN; intercompany and one-time vendors are neither. The PCT dashboard defaults its year filter to the dataset as-of year, so an answer with no year covers all years and will not match the default screen. Source: PCT segment.ts and vendortype.ts, 2026-12-10.',
   ARRAY['pct','segment','project','procurement','purch org','local','import','vendor type','year'],
   'verified', FALSE, 'curator', 'jerry.hakim@energi-up.com')
ON CONFLICT (slug) DO UPDATE
  SET title = EXCLUDED.title, body = EXCLUDED.body, tags = EXCLUDED.tags, updated_at = now();

COMMIT;
