-- 220: buy-side ready. Client-ready verification of a program's owner, approval
-- status and territory rights, and buyer shortlists with a tracked pipeline.
--
-- Why: the Dec 24 2026 audit of the top 50 programs found ~18% with the wrong owner
-- and ~21% with the wrong availability (in-licensed assets labeled originator,
-- acquisitions not propagated, approved products treated as pipeline, China JV rights
-- missed). Nothing goes to a buyer on the engine's say-so: a person confirms the owner,
-- the approval status and each territory against cited public evidence first.
--
--   1. radar_asset_verifications: one row per human verification of a program
--      (program_key, migration 156). History is kept; the newest row per program is
--      current. A 'verified' row must cite at least one evidence item for the owner,
--      the approval status and every territory it confirms open or held. Evidence is
--      a fetchable http(s) URL, or one of our deal records (deal_id), plus a verbatim
--      quote. Model output is never evidence. The CHECK below enforces this in the
--      database, so neither the app nor a hand-written INSERT can mark a program
--      verified without citations.
--   2. radar_asset_verifications_current: the current row per program with an
--      effective status: 'stale' after expires_at (default 90 days) or when a deal was
--      linked to the program (radar_deal_program_links, migration 192) after the
--      verification and is not in its snapshot of linked deals.
--   3. radar_buyer_shortlists / radar_buyer_shortlist_items: a ranked shortlist per
--      mandate or ad-hoc buyer profile, with per-program status
--      candidate -> verified -> sent -> interested | pass (or dropped).
--
-- Security (migrations 222/223 rules): RLS on every table with explicit policies;
-- writes only through the service role behind the admin gate (lib/admin-auth.ts);
-- authenticated users may read their own or their team's rows. No SECURITY DEFINER
-- functions. Every UPDATE/DELETE carries a WHERE (pg_safeupdate).
--
-- Consumes, but does not need, radar_program_territory_rights (migration 219,
-- feat/territory-rights): the app feature-detects it.
--
-- Idempotent: safe to re-run.

BEGIN;

-- ── 1. Evidence rules (pure, IMMUTABLE so CHECK constraints can call them) ──────

CREATE OR REPLACE FUNCTION public.radar_verification_evidence_valid(item jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT jsonb_typeof(item) = 'object'
     AND coalesce(item->>'kind', '') IN ('company_pipeline', 'sec_filing', 'press_release', 'registry', 'deal_record', 'other')
     AND length(btrim(coalesce(item->>'quote', ''))) >= 8
     AND coalesce(item->>'accessed_at', '') ~ '^\d{4}-\d{2}-\d{2}'
     AND (
       coalesce(item->>'url', '') ~* '^https?://[^\s/]+\.[^\s]+'
       OR (item->>'kind' = 'deal_record'
           AND coalesce(item->>'deal_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     )
$$;

COMMENT ON FUNCTION public.radar_verification_evidence_valid(jsonb) IS
  'True when an evidence item can count: a known kind, an http(s) URL (or a deal_record with a deal_id), an accessed_at date and a quote of 8+ characters (migration 220).';

-- Claims a 'verified' row has no valid evidence for: 'owner', 'approval', and
-- 'territory:<CODE>' for every territory confirmed open or held. Empty = complete.
CREATE OR REPLACE FUNCTION public.radar_verification_evidence_gaps(
  p_evidence jsonb,
  p_owner text,
  p_approval text,
  p_open text[],
  p_held jsonb
)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  WITH supported AS (
    SELECT DISTINCT s.tag
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_evidence) = 'array' THEN p_evidence ELSE '[]'::jsonb END) e(item)
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(e.item->'supports') = 'array' THEN e.item->'supports' ELSE '[]'::jsonb END
    ) s(tag)
    WHERE public.radar_verification_evidence_valid(e.item)
  ),
  needed AS (
    SELECT 'owner'::text AS tag WHERE coalesce(btrim(p_owner), '') <> ''
    UNION SELECT 'approval' WHERE coalesce(p_approval, '') <> ''
    UNION SELECT 'territory:' || upper(t) FROM unnest(coalesce(p_open, '{}'::text[])) t
    UNION SELECT 'territory:' || upper(h.item->>'territory')
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_held) = 'array' THEN p_held ELSE '[]'::jsonb END) h(item)
      WHERE coalesce(h.item->>'territory', '') <> ''
  )
  SELECT coalesce(array_agg(n.tag ORDER BY n.tag), '{}'::text[])
  FROM needed n
  WHERE n.tag NOT IN (SELECT tag FROM supported)
$$;

COMMENT ON FUNCTION public.radar_verification_evidence_gaps(jsonb, text, text, text[], jsonb) IS
  'Claims of a verification without a valid cited evidence item (owner, approval, territory:<CODE>); empty when complete (migration 220).';

-- ── 2. radar_asset_verifications ────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.radar_asset_verifications (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  program_key                text NOT NULL,
  asset_id                   uuid REFERENCES public.clinical_assets(id) ON DELETE SET NULL,
  team_id                    uuid REFERENCES public.teams(id) ON DELETE SET NULL,
  status                     text NOT NULL CHECK (status IN ('verified', 'rejected', 'stale')),
  verified_by                uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  verified_at                timestamptz NOT NULL DEFAULT now(),
  expires_at                 timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  owner_confirmed            text,
  owner_company_id           uuid REFERENCES public.companies(id) ON DELETE SET NULL,
  owner_note                 text,
  approval_status            text CHECK (approval_status IN ('pipeline', 'approved', 'approved_some')),
  approved_in                text[] NOT NULL DEFAULT '{}',
  territories_confirmed_open text[] NOT NULL DEFAULT '{}',
  -- [{territory: 'CN', holder: 'Partner Co', note: '...'}]
  territories_confirmed_held jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- [{url?, deal_id?, kind, accessed_at, quote, supports: ['owner','approval','territory:JP']}]
  evidence                   jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- radar_deal_program_links.deal_id for the program at verification time (staleness check).
  linked_deal_ids            uuid[] NOT NULL DEFAULT '{}',
  notes                      text,
  stale_reason               text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT radar_asset_verifications_evidence_array
    CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_typeof(territories_confirmed_held) = 'array'),
  CONSTRAINT radar_asset_verifications_expiry_after_verify
    CHECK (expires_at > verified_at),
  -- A 'verified' row names the owner, the approval status and at least one territory,
  -- and every one of those claims has a valid cited evidence item.
  CONSTRAINT radar_asset_verifications_verified_complete CHECK (
    status <> 'verified' OR (
      verified_by IS NOT NULL
      AND coalesce(btrim(owner_confirmed), '') <> ''
      AND approval_status IS NOT NULL
      AND (approval_status = 'pipeline' OR cardinality(approved_in) > 0)
      AND (cardinality(territories_confirmed_open) + jsonb_array_length(territories_confirmed_held)) > 0
      AND cardinality(public.radar_verification_evidence_gaps(
            evidence, owner_confirmed, approval_status, territories_confirmed_open, territories_confirmed_held)) = 0
    )
  ),
  CONSTRAINT radar_asset_verifications_rejected_noted
    CHECK (status <> 'rejected' OR coalesce(btrim(notes), '') <> '')
);

CREATE INDEX IF NOT EXISTS idx_radar_asset_verifications_program
  ON public.radar_asset_verifications (program_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_radar_asset_verifications_asset
  ON public.radar_asset_verifications (asset_id) WHERE asset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_radar_asset_verifications_team
  ON public.radar_asset_verifications (team_id, created_at DESC) WHERE team_id IS NOT NULL;

COMMENT ON TABLE public.radar_asset_verifications IS
  'Human verification of a program for client use: owner, approval status and territory rights, each backed by cited public evidence (URL or deal record + quote). Newest row per program_key is current; see radar_asset_verifications_current (migration 220).';

DROP TRIGGER IF EXISTS update_radar_asset_verifications_updated_at ON public.radar_asset_verifications;
CREATE TRIGGER update_radar_asset_verifications_updated_at
  BEFORE UPDATE ON public.radar_asset_verifications
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.radar_asset_verifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access radar_asset_verifications" ON public.radar_asset_verifications;
CREATE POLICY "Service role full access radar_asset_verifications"
  ON public.radar_asset_verifications FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Verifier or team reads verifications" ON public.radar_asset_verifications;
CREATE POLICY "Verifier or team reads verifications"
  ON public.radar_asset_verifications FOR SELECT TO authenticated
  USING (
    verified_by = auth.uid()
    OR (team_id IS NOT NULL AND team_id IN (SELECT public.user_team_ids()))
  );

REVOKE INSERT, UPDATE, DELETE ON public.radar_asset_verifications FROM anon, authenticated;
REVOKE ALL ON public.radar_asset_verifications FROM anon;

-- ── 3. Current verification per program, with effective (stale-aware) status ────

CREATE OR REPLACE VIEW public.radar_asset_verifications_current
WITH (security_invoker = true) AS
SELECT v.*,
       CASE
         WHEN v.status <> 'verified' THEN v.status
         WHEN v.expires_at <= now() THEN 'stale'
         WHEN nl.new_deal_id IS NOT NULL THEN 'stale'
         ELSE 'verified'
       END AS effective_status,
       CASE
         WHEN v.status <> 'verified' THEN v.stale_reason
         WHEN v.expires_at <= now() THEN 'expired'
         WHEN nl.new_deal_id IS NOT NULL THEN 'new_deal_linked'
         ELSE NULL
       END AS effective_stale_reason,
       nl.new_deal_id
FROM (
  SELECT DISTINCT ON (program_key) *
  FROM public.radar_asset_verifications
  ORDER BY program_key, created_at DESC, id DESC
) v
LEFT JOIN LATERAL (
  SELECT l.deal_id AS new_deal_id
  FROM public.radar_deal_program_links l
  WHERE l.program_key = v.program_key
    AND l.created_at > v.verified_at
    AND NOT (l.deal_id = ANY (v.linked_deal_ids))
  ORDER BY l.created_at DESC
  LIMIT 1
) nl ON true;

COMMENT ON VIEW public.radar_asset_verifications_current IS
  'Newest verification per program_key; effective_status is stale after expires_at or when a deal not in linked_deal_ids was linked after verified_at (migration 220).';

REVOKE ALL ON public.radar_asset_verifications_current FROM anon;
GRANT SELECT ON public.radar_asset_verifications_current TO authenticated, service_role;

-- ── 4. Buyer shortlists ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.radar_buyer_shortlists (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  team_id       uuid REFERENCES public.teams(id) ON DELETE SET NULL,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  mandate_id    uuid REFERENCES public.radar_user_mandates(id) ON DELETE SET NULL,
  -- Buyer profile used to build the list: territory, TAs, modalities, phases,
  -- max crowding, owner regions/types (lib/radar/buyside/shortlist.ts BuyerProfile).
  buyer_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes         text,
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT radar_buyer_shortlists_profile_object CHECK (jsonb_typeof(buyer_profile) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_radar_buyer_shortlists_user ON public.radar_buyer_shortlists (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_radar_buyer_shortlists_team ON public.radar_buyer_shortlists (team_id, created_at DESC) WHERE team_id IS NOT NULL;

COMMENT ON TABLE public.radar_buyer_shortlists IS
  'Buy-side shortlist for a mandate or ad-hoc buyer profile; items in radar_buyer_shortlist_items (migration 220).';

CREATE TABLE IF NOT EXISTS public.radar_buyer_shortlist_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shortlist_id    uuid NOT NULL REFERENCES public.radar_buyer_shortlists(id) ON DELETE CASCADE,
  program_key     text NOT NULL,
  asset_id        uuid REFERENCES public.clinical_assets(id) ON DELETE SET NULL,
  rank            integer,
  status          text NOT NULL DEFAULT 'candidate'
                  CHECK (status IN ('candidate', 'verified', 'sent', 'interested', 'pass', 'dropped')),
  match_reasons   text[] NOT NULL DEFAULT '{}',
  -- Snapshot at build time: readiness factors, rights status, terms band.
  snapshot        jsonb NOT NULL DEFAULT '{}'::jsonb,
  verification_id uuid REFERENCES public.radar_asset_verifications(id) ON DELETE SET NULL,
  sent_at         timestamptz,
  feedback_at     timestamptz,
  feedback_reason text,
  added_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT radar_buyer_shortlist_items_uq UNIQUE (shortlist_id, program_key),
  CONSTRAINT radar_buyer_shortlist_items_sent_dated
    CHECK (status NOT IN ('sent', 'interested', 'pass') OR sent_at IS NOT NULL),
  CONSTRAINT radar_buyer_shortlist_items_feedback_dated
    CHECK (status NOT IN ('interested', 'pass') OR feedback_at IS NOT NULL),
  CONSTRAINT radar_buyer_shortlist_items_pass_reason
    CHECK (status <> 'pass' OR coalesce(btrim(feedback_reason), '') <> '')
);

CREATE INDEX IF NOT EXISTS idx_radar_buyer_shortlist_items_list ON public.radar_buyer_shortlist_items (shortlist_id, rank);
CREATE INDEX IF NOT EXISTS idx_radar_buyer_shortlist_items_program ON public.radar_buyer_shortlist_items (program_key);

COMMENT ON TABLE public.radar_buyer_shortlist_items IS
  'One program on a buyer shortlist: candidate -> verified -> sent -> interested | pass (or dropped). sent requires a current verification (enforced in lib/radar/buyside/shortlist.ts) (migration 220).';

DROP TRIGGER IF EXISTS update_radar_buyer_shortlists_updated_at ON public.radar_buyer_shortlists;
CREATE TRIGGER update_radar_buyer_shortlists_updated_at
  BEFORE UPDATE ON public.radar_buyer_shortlists
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS update_radar_buyer_shortlist_items_updated_at ON public.radar_buyer_shortlist_items;
CREATE TRIGGER update_radar_buyer_shortlist_items_updated_at
  BEFORE UPDATE ON public.radar_buyer_shortlist_items
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.radar_buyer_shortlists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.radar_buyer_shortlist_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access radar_buyer_shortlists" ON public.radar_buyer_shortlists;
CREATE POLICY "Service role full access radar_buyer_shortlists"
  ON public.radar_buyer_shortlists FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Owner or team reads shortlists" ON public.radar_buyer_shortlists;
CREATE POLICY "Owner or team reads shortlists"
  ON public.radar_buyer_shortlists FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (team_id IS NOT NULL AND team_id IN (SELECT public.user_team_ids()))
  );

DROP POLICY IF EXISTS "Service role full access radar_buyer_shortlist_items" ON public.radar_buyer_shortlist_items;
CREATE POLICY "Service role full access radar_buyer_shortlist_items"
  ON public.radar_buyer_shortlist_items FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "Owner or team reads shortlist items" ON public.radar_buyer_shortlist_items;
CREATE POLICY "Owner or team reads shortlist items"
  ON public.radar_buyer_shortlist_items FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.radar_buyer_shortlists s
      WHERE s.id = shortlist_id
        AND (s.user_id = auth.uid() OR (s.team_id IS NOT NULL AND s.team_id IN (SELECT public.user_team_ids())))
    )
  );

REVOKE INSERT, UPDATE, DELETE ON public.radar_buyer_shortlists, public.radar_buyer_shortlist_items FROM anon, authenticated;
REVOKE ALL ON public.radar_buyer_shortlists, public.radar_buyer_shortlist_items FROM anon;

COMMIT;
