-- 207: company signals v3 (Search & Evaluation metric company_signal_coverage).
--
-- Dec 1 2026: 3,880 of 10,685 feed companies (36.3%) covered. Three changes, each a real signal or a
-- definition bug, none a relabeling:
--
--   1. company_grants takes every NIH award to a company, not only SBIR/STTR: R&D contracts
--      (N01/N43/N44, 75N…) and research grants / cooperative agreements to "Domestic For-Profits"
--      organizations, plus awards to organizations in the main non-US biotech countries matched only to
--      a company row in that country (lib/ingestion/nih-grants.ts, cursor nih_grants_v2, FY 1985 on).
--   2. company_relations source 'brand_parent': a row whose name starts with a listed group's house
--      brand ("Janssen Vaccines & Prevention B.V." -> Johnson & Johnson), from a curated table where each
--      parent is pinned by its exchange listing (lib/entities/company-family.ts BRAND_PARENTS).
--   3. company_signal_covered: a family's financials / listing roll down from any TOP member of the
--      family (a member that is nobody's accepted subsidiary), not only from companies.family_id's row.
--      radar_refresh_company_families picks the root among several top members by tie-breaks, so the
--      Merck & Co. family is rooted at "Merck Sharp & Dohme B.v." (same_entity twin, no listing) while
--      "Merck" holds the NYSE listing: 20+ "…, a subsidiary of Merck & Co., Inc." rows were uncovered.
--      A listed SUBSIDIARY (it has an accepted subsidiary relation) still never covers its parent.
--
-- Apply after 198. Idempotent. Re-run of company_signal_coverage_stats() shows the effect.

-- 1. NIH programs ─────────────────────────────────────────────────────────────
ALTER TABLE public.company_grants DROP CONSTRAINT IF EXISTS company_grants_program_check;
ALTER TABLE public.company_grants ADD CONSTRAINT company_grants_program_check
  CHECK (program IN ('nih_sbir', 'nih_sttr', 'nih_contract', 'nih_research'));

COMMENT ON TABLE public.company_grants IS
  'Non-dilutive grants and contracts to the company (migrations 198, 207): NIH awards from NIH RePORTER, one row per award (appl_id). program nih_sbir / nih_sttr (small-business awards), nih_contract (R&D contracts), nih_research (research grants and cooperative agreements to for-profit organizations, or to a non-US company matched in its own country). awarded_at = award notice date (else project start, else 1 Oct of the fiscal year) so point-in-time features key on it. Kept out of company_financing_events on purpose: the 189 financing features count every non-amendment event as a raise.';

-- 2. brand_parent relations ──────────────────────────────────────────────────
ALTER TABLE public.company_relations DROP CONSTRAINT IF EXISTS company_relations_source_check;
ALTER TABLE public.company_relations ADD CONSTRAINT company_relations_source_check
  CHECK (source IN ('name_parent', 'email_domain', 'acquisition_codes', 'model', 'manual', 'name_stem', 'brand_parent'));

-- 3. coverage definition ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.company_signal_covered(p_company_id uuid)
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
             -- a top member: the root, or a row that is nobody's accepted subsidiary
             AND (m.id = c.family_id OR NOT EXISTS (
                   SELECT 1 FROM public.company_relations r
                   WHERE r.company_id = m.id AND r.relation = 'subsidiary' AND r.status = 'accepted'))
             AND (EXISTS (SELECT 1 FROM public.company_financials x WHERE x.company_id = m.id)
                  OR EXISTS (SELECT 1 FROM public.company_listings x WHERE x.company_id = m.id AND x.listing_status = 'listed')));
$$;

COMMENT ON FUNCTION public.company_signal_covered(uuid) IS
  'Scorecard company_signal_coverage definition (migrations 198, 207): own row in company_financials / company_listings / company_financing_events / company_grants / company_intent_signals, or a top member of its corporate family (the family root, or a member that is nobody''s accepted subsidiary) with financials or a live listing. Financing, grants and intent never roll down; a listed subsidiary never covers its parent.';

-- 4. Companies House share allotments ────────────────────────────────────────
-- lib/ingestion/companies-house.ts (no-op until COMPANIES_HOUSE_API_KEY is set): one event per SH01
-- filing ("return of allotment of shares") of a UK company resolved by exact name. SH01 also covers
-- option exercises, so the type is share_allotment and amount_usd stays NULL.
ALTER TABLE public.company_financing_events DROP CONSTRAINT IF EXISTS company_financing_events_event_type_check;
ALTER TABLE public.company_financing_events ADD CONSTRAINT company_financing_events_event_type_check
  CHECK (event_type IN ('placing', 'share_subscription', 'rights_issue', 'open_offer', 'convertible_bonds', 'form_d', 'form_d_amendment', 'share_allotment'));
ALTER TABLE public.company_financing_events DROP CONSTRAINT IF EXISTS company_financing_events_source_check;
ALTER TABLE public.company_financing_events ADD CONSTRAINT company_financing_events_source_check
  CHECK (source IN ('hkex_announcement', 'sec_form_d', 'companies_house'));

-- 5. Listing dates from primary records ──────────────────────────────────────
-- lib/ingestion/listing-dates.ts fills company_listings.listed_at where the exchange list states no
-- date: HKEX New Listing Reports, the first SEC Form 8-A12B of the listing's CIK (NASDAQ / NYSE),
-- the ASX company header. Provenance lives in its own columns because the list refreshes rewrite
-- evidence and metadata.
ALTER TABLE public.company_listings
  ADD COLUMN IF NOT EXISTS listed_at_source     text CHECK (listed_at_source IS NULL OR listed_at_source IN ('exchange_list', 'hkex_new_listing_report', 'sec_8a12b', 'asx_company_header')),
  ADD COLUMN IF NOT EXISTS listed_at_source_url text CHECK (listed_at_source_url IS NULL OR listed_at_source_url ~ '^https://');
COMMENT ON COLUMN public.company_listings.listed_at_source IS
  'Where listed_at came from (206): exchange_list (the list itself: SSE, SZSE, TWSE, TPEx), hkex_new_listing_report, sec_8a12b (filing date of the first Form 8-A12B: the registration of the shares on a national exchange, days before trading), asx_company_header. NULL with a date = exchange_list rows written before 206.';
