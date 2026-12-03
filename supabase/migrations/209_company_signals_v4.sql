-- 209: company signals v4 (Search & Evaluation metric company_signal_coverage).
--
-- Requires 207 (PR #169): the check constraints below restate 207's values and add new ones.
--
-- Dec 2 2026: 4,227 of 11,017 feed companies (38.4%) covered. Three changes, each a real signal or a
-- definition bug, none a relabeling:
--
--   1. company_financing_events source 'bodacc': French capital increases published in the BODACC
--      (DILA open data), event_type 'capital_increase' (lib/ingestion/bodacc.ts).
--   2. company_financing_events source 'press_release': a company's own financing round announced on
--      PR Newswire / GlobeNewswire / Business Wire, already stored in press_releases; event types
--      'equity_round', 'ipo', 'public_offering', 'private_placement' (lib/ingestion/press-release-financing.ts).
--      Deterministic headline rules, no AI.
--   3. company_signal_covered: a merged row (companies.merged_into set) is covered when the row it was
--      merged into is. merged_into means "this row is that company"; 108 such rows still own feed
--      programs (assets were never repointed) and, being merged, are skipped by every matcher
--      (company_signal_match_subjects requires merged_into IS NULL), so they could never be covered.
--      62 of them were merged into a covered company.
--
--   4. company_listings exchange 'FWB': Deutsche Börse's list of companies listed on the Frankfurt Stock
--      Exchange (Prime / General Standard, Scale, Basic Board; lib/ingestion/listings.ts). Bayer, Merck
--      KGaA, Fresenius, Evotec, Formycon … had no listing row because no German list was read; with it the
--      curated brand_parent table pins Bayer, Merck KGaA (Merck Serono / EMD Serono), Fresenius Kabi and
--      Fresenius Medical Care to their Frankfurt listings.
--
-- Idempotent. Re-run of company_signal_coverage_stats() shows the effect.

-- 1–2. financing event types and sources ─────────────────────────────────────
ALTER TABLE public.company_financing_events DROP CONSTRAINT IF EXISTS company_financing_events_event_type_check;
ALTER TABLE public.company_financing_events ADD CONSTRAINT company_financing_events_event_type_check
  CHECK (event_type IN ('placing', 'share_subscription', 'rights_issue', 'open_offer', 'convertible_bonds', 'form_d', 'form_d_amendment',
                        'share_allotment', 'capital_increase', 'equity_round', 'ipo', 'public_offering', 'private_placement'));
ALTER TABLE public.company_financing_events DROP CONSTRAINT IF EXISTS company_financing_events_source_check;
ALTER TABLE public.company_financing_events ADD CONSTRAINT company_financing_events_source_check
  CHECK (source IN ('hkex_announcement', 'sec_form_d', 'companies_house', 'bodacc', 'press_release'));

COMMENT ON COLUMN public.company_financing_events.event_type IS
  'placing / share_subscription / rights_issue / open_offer / convertible_bonds (HKEX announcements), form_d / form_d_amendment (SEC), share_allotment (Companies House SH01, 207), capital_increase (BODACC, 209), equity_round / ipo / public_offering / private_placement (issuer press release on a wire, 209). Every type except form_d_amendment counts as a raise in company_signal_features_asof.';

-- 4. Frankfurt listings ──────────────────────────────────────────────────────
ALTER TABLE public.company_listings DROP CONSTRAINT IF EXISTS company_listings_exchange_check;
ALTER TABLE public.company_listings ADD CONSTRAINT company_listings_exchange_check
  CHECK (exchange IN ('SSE', 'SZSE', 'BSE_CN', 'HKEX', 'JPX', 'KRX', 'TWSE', 'TPEX', 'ASX', 'TSX', 'TSXV',
                      'EURONEXT', 'SIX', 'FWB', 'NASDAQ', 'NYSE', 'NYSE_AMERICAN', 'CBOE', 'OTC', 'SEC_FILER'));

-- 3. coverage definition ─────────────────────────────────────────────────────
-- The 207 body, unchanged, under its own name; company_signal_covered adds the merged-row rule.
CREATE OR REPLACE FUNCTION public.company_signal_covered_own(p_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT EXISTS (SELECT 1 FROM public.company_financials x WHERE x.company_id = p_company_id)
      OR EXISTS (SELECT 1 FROM public.company_listings x WHERE x.company_id = p_company_id)
      OR EXISTS (SELECT 1 FROM public.company_financing_events x WHERE x.company_id = p_company_id)
      OR EXISTS (SELECT 1 FROM public.company_grants x WHERE x.company_id = p_company_id)
      OR EXISTS (SELECT 1 FROM public.company_intent_signals x WHERE x.company_id = p_company_id)
      OR EXISTS (
           SELECT 1
           FROM public.companies c
           JOIN public.companies m ON m.family_id = c.family_id AND m.id <> c.id
           WHERE c.id = p_company_id AND c.family_id IS NOT NULL
             AND (m.id = c.family_id OR NOT EXISTS (
                   SELECT 1 FROM public.company_relations r
                   WHERE r.company_id = m.id AND r.relation = 'subsidiary' AND r.status = 'accepted'))
             AND (EXISTS (SELECT 1 FROM public.company_financials x WHERE x.company_id = m.id)
                  OR EXISTS (SELECT 1 FROM public.company_listings x WHERE x.company_id = m.id AND x.listing_status = 'listed')));
$$;

CREATE OR REPLACE FUNCTION public.company_signal_covered(p_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT public.company_signal_covered_own(p_company_id)
      OR EXISTS (
           SELECT 1 FROM public.companies c
           WHERE c.id = p_company_id AND c.merged_into IS NOT NULL AND c.merged_into <> c.id
             AND public.company_signal_covered_own(c.merged_into));
$$;

COMMENT ON FUNCTION public.company_signal_covered_own(uuid) IS
  'company_signal_covered without the merged-row rule (the 207 definition): own row in company_financials / company_listings / company_financing_events / company_grants / company_intent_signals, or a top member of its corporate family with financials or a live listing.';
COMMENT ON FUNCTION public.company_signal_covered(uuid) IS
  'Scorecard company_signal_coverage definition (migrations 198, 207, 209): company_signal_covered_own(company), or, for a merged row (companies.merged_into), company_signal_covered_own(the row it was merged into). Mirrored in lib/ingestion/signal-coverage.ts for dry runs.';
