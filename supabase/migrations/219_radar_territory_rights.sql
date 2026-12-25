-- 219: Rights by territory — a per-program ledger of who holds which territory.
--
-- A regional buyer's first question about any asset is "are rights open in MY
-- territory, who holds the rest, and how do you know?". Until now the feed had
-- one coarse label per program (partnership_status / rights_available). The
-- Dec 24 audit of the top 50 feed programs found ~20% wrong availability,
-- mostly territory errors (China rights held by a JV partner, an option deal
-- ignored, an acquisition not propagated).
--
-- This migration adds:
--   * radar_territory_aliases + radar_territory_* parser functions: the SQL twin
--     of lib/radar/territory-rights.ts (24 leaf territories; "Greater China",
--     "ex-US", "global excluding Japan" etc. expand to leaves; anything the
--     parser cannot read is unknown_scope, never a guess). The alias seed is
--     generated from TERRITORY_ALIASES; __tests__/lib/territory-rights-219.test.ts
--     keeps the two in step.
--   * radar_program_territory_rights: one row per (program_key, territory) with
--     the status (licensed_out / optioned / co_development / acquired /
--     non_exclusive / retained_by_owner), holder, deal, date, verification and
--     source URL.
--   * radar_refresh_territory_rights(): set-based rebuild of the ledger plus
--     four denormalized columns on clinical_assets that the feed filter and the
--     mandate matcher read (rights_open_territories, rights_blocked_territories,
--     rights_confidence, rights_as_of). NULL there = no deal found.
--   * radar_program_territory_summary: per-program open / held / confidence view.
--   * radar_user_mandates.rights_open_in: territories a mandate needs open.
--
-- Deal -> program evidence: radar_deal_program_links (migration 192), the
-- partnership refresh's clinical_assets.deal_ids (out-licensing deals only),
-- and acquisitions of the owning company (every program of the target, while
-- the target still has its own company row). Deals where the program's owner
-- is the licensee (in-licenses, intra-family deals) are left out.
-- Only canonical, non-synthetic deals that are not rejected or flagged count.
--
-- Does not touch ownership_status, radar_refresh_availability or any other
-- existing column or function. Every UPDATE / DELETE has a WHERE clause
-- (pg_safeupdate under PostgREST). Apply after 215. Idempotent.
--
-- Run the first refresh from a session with its own timeout (it parses every
-- linked deal and writes ~80k ledger rows); later runs re-parse only changed
-- deals and write only changed rows:
--   SET statement_timeout = '120s'; SELECT public.radar_refresh_territory_rights();

-- ── Vocabulary ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.radar_territory_leaves()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT ARRAY[
    'us', 'canada', 'mexico', 'brazil', 'latam',
    'eu', 'uk', 'switzerland', 'europe_other', 'russia_cis', 'turkey',
    'israel', 'gcc', 'mena', 'africa',
    'japan', 'china', 'hong_kong_macau', 'taiwan', 'south_korea', 'asean', 'india', 'asia_other',
    'australia_nz'
  ]::text[];
$$;

-- Leaves of p, deduplicated, in vocabulary order.
CREATE OR REPLACE FUNCTION public.radar_territory_order(p text[])
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(t ORDER BY o), '{}'::text[])
  FROM unnest(public.radar_territory_leaves()) WITH ORDINALITY AS l(t, o)
  WHERE t = ANY (coalesce(p, '{}'::text[]));
$$;

CREATE TABLE IF NOT EXISTS public.radar_territory_aliases (
  alias  text PRIMARY KEY,
  -- Leaf territories, or {ALL} (worldwide) / {ROW} (rest of world: only readable as the base of an exclusion).
  leaves text[] NOT NULL
);
COMMENT ON TABLE public.radar_territory_aliases IS
  'Normalized territory alias -> leaf territories (migration 219). Generated from lib/radar/territory-rights.ts TERRITORY_ALIASES.';
ALTER TABLE public.radar_territory_aliases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access radar_territory_aliases" ON public.radar_territory_aliases;
CREATE POLICY "Service role full access radar_territory_aliases"
  ON public.radar_territory_aliases FOR ALL TO service_role USING (true) WITH CHECK (true);

INSERT INTO public.radar_territory_aliases (alias, leaves) VALUES
  ('afghanistan', '{asia_other}'),
  ('africa', '{africa}'),
  ('albania', '{europe_other}'),
  ('algeria', '{mena}'),
  ('americas', '{us,canada,mexico,brazil,latam}'),
  ('andorra', '{eu}'),
  ('angola', '{africa}'),
  ('anz', '{australia_nz}'),
  ('apac', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other,australia_nz}'),
  ('argentina', '{latam}'),
  ('armenia', '{russia_cis}'),
  ('asean', '{asean}'),
  ('asia', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other}'),
  ('asia pac', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other,australia_nz}'),
  ('asia pacific', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other,australia_nz}'),
  ('asian', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other}'),
  ('australia', '{australia_nz}'),
  ('austria', '{eu}'),
  ('azerbaijan', '{russia_cis}'),
  ('bahamas', '{latam}'),
  ('bahrain', '{gcc}'),
  ('balkans', '{europe_other}'),
  ('bangladesh', '{asia_other}'),
  ('barbados', '{latam}'),
  ('belarus', '{russia_cis}'),
  ('belgium', '{eu}'),
  ('belize', '{latam}'),
  ('benelux', '{eu}'),
  ('benin', '{africa}'),
  ('bhutan', '{asia_other}'),
  ('bolivia', '{latam}'),
  ('bosnia', '{europe_other}'),
  ('botswana', '{africa}'),
  ('brazil', '{brazil}'),
  ('britain', '{uk}'),
  ('brunei', '{asean}'),
  ('brunei darussalam', '{asean}'),
  ('bulgaria', '{eu}'),
  ('burkina faso', '{africa}'),
  ('burma', '{asean}'),
  ('cambodia', '{asean}'),
  ('cameroon', '{africa}'),
  ('canada', '{canada}'),
  ('cape verde', '{africa}'),
  ('caribbean', '{latam}'),
  ('caucasus', '{russia_cis}'),
  ('central america', '{latam}'),
  ('central asia', '{russia_cis}'),
  ('chile', '{latam}'),
  ('china', '{china}'),
  ('china mainland', '{china}'),
  ('china region', '{china,hong_kong_macau,taiwan}'),
  ('chinese mainland', '{china}'),
  ('cis', '{russia_cis}'),
  ('colombia', '{latam}'),
  ('commonwealth of independent states', '{russia_cis}'),
  ('costa rica', '{latam}'),
  ('cote divoire', '{africa}'),
  ('croatia', '{eu}'),
  ('cuba', '{latam}'),
  ('cyprus', '{eu}'),
  ('czech republic', '{eu}'),
  ('czechia', '{eu}'),
  ('dach', '{eu,switzerland}'),
  ('denmark', '{eu}'),
  ('district of columbia', '{us}'),
  ('djibouti', '{africa}'),
  ('dominican republic', '{latam}'),
  ('eaeu', '{russia_cis}'),
  ('east africa', '{africa}'),
  ('east asia', '{japan,china,hong_kong_macau,taiwan,south_korea}'),
  ('east timor', '{asean}'),
  ('eastern europe', '{eu,europe_other}'),
  ('ecuador', '{latam}'),
  ('eea', '{eu}'),
  ('egypt', '{mena}'),
  ('el salvador', '{latam}'),
  ('emea', '{eu,uk,switzerland,europe_other,russia_cis,turkey,israel,gcc,mena,africa}'),
  ('england', '{uk}'),
  ('eritrea', '{africa}'),
  ('estonia', '{eu}'),
  ('eswatini', '{africa}'),
  ('ethiopia', '{africa}'),
  ('eu', '{eu}'),
  ('eu countries', '{eu}'),
  ('eu uk', '{eu,uk}'),
  ('eu27', '{eu}'),
  ('eu28', '{eu}'),
  ('eu5', '{eu,uk}'),
  ('eurasia', '{russia_cis}'),
  ('europe', '{eu,uk,switzerland,europe_other}'),
  ('european', '{eu,uk,switzerland,europe_other}'),
  ('european economic area', '{eu}'),
  ('european union', '{eu}'),
  ('finland', '{eu}'),
  ('former ussr', '{russia_cis}'),
  ('france', '{eu}'),
  ('gambia', '{africa}'),
  ('gaza', '{mena}'),
  ('gaza strip', '{mena}'),
  ('gb', '{uk}'),
  ('gcc', '{gcc}'),
  ('georgia', '{russia_cis}'),
  ('germany', '{eu}'),
  ('ghana', '{africa}'),
  ('global', '{ALL}'),
  ('great britain', '{uk}'),
  ('greater china', '{china,hong_kong_macau,taiwan}'),
  ('greater china region', '{china,hong_kong_macau,taiwan}'),
  ('greece', '{eu}'),
  ('guam', '{us}'),
  ('guatemala', '{latam}'),
  ('guinea', '{africa}'),
  ('guinea bissau', '{africa}'),
  ('gulf', '{gcc}'),
  ('gulf cooperation council', '{gcc}'),
  ('guyana', '{latam}'),
  ('haiti', '{latam}'),
  ('herzegovina', '{europe_other}'),
  ('hk', '{hong_kong_macau}'),
  ('honduras', '{latam}'),
  ('hong kong', '{hong_kong_macau}'),
  ('hong kong macau', '{hong_kong_macau}'),
  ('hungary', '{eu}'),
  ('iberia', '{eu}'),
  ('iceland', '{eu}'),
  ('india', '{india}'),
  ('indonesia', '{asean}'),
  ('international', '{ALL}'),
  ('iran', '{mena}'),
  ('iraq', '{mena}'),
  ('ireland', '{eu}'),
  ('israel', '{israel}'),
  ('italy', '{eu}'),
  ('ivory coast', '{africa}'),
  ('jamaica', '{latam}'),
  ('japan', '{japan}'),
  ('jordan', '{mena}'),
  ('kazakhstan', '{russia_cis}'),
  ('kenya', '{africa}'),
  ('kingdom of saudi arabia', '{gcc}'),
  ('korea', '{south_korea}'),
  ('kosovo', '{europe_other}'),
  ('ksa', '{gcc}'),
  ('kuwait', '{gcc}'),
  ('kyrgyzstan', '{russia_cis}'),
  ('laos', '{asean}'),
  ('latam', '{mexico,brazil,latam}'),
  ('latin america', '{mexico,brazil,latam}'),
  ('latvia', '{eu}'),
  ('lebanon', '{mena}'),
  ('lesotho', '{africa}'),
  ('levant', '{mena}'),
  ('liberia', '{africa}'),
  ('libya', '{mena}'),
  ('lichtenstein', '{eu}'),
  ('liechtenstein', '{eu}'),
  ('lithuania', '{eu}'),
  ('luxembourg', '{eu}'),
  ('macao', '{hong_kong_macau}'),
  ('macau', '{hong_kong_macau}'),
  ('macedonia', '{europe_other}'),
  ('madagascar', '{africa}'),
  ('mainland', '{china}'),
  ('mainland china', '{china}'),
  ('mainland peoples republic of china', '{china}'),
  ('malawi', '{africa}'),
  ('malaysia', '{asean}'),
  ('maldives', '{asia_other}'),
  ('mali', '{africa}'),
  ('malta', '{eu}'),
  ('mauritius', '{africa}'),
  ('mena', '{gcc,mena}'),
  ('mexico', '{mexico}'),
  ('middle east', '{gcc,mena}'),
  ('moldova', '{russia_cis}'),
  ('monaco', '{eu}'),
  ('mongolia', '{asia_other}'),
  ('montenegro', '{europe_other}'),
  ('morocco', '{mena}'),
  ('mozambique', '{africa}'),
  ('myanmar', '{asean}'),
  ('namibia', '{africa}'),
  ('nepal', '{asia_other}'),
  ('netherlands', '{eu}'),
  ('new zealand', '{australia_nz}'),
  ('nicaragua', '{latam}'),
  ('niger', '{africa}'),
  ('nigeria', '{africa}'),
  ('nordic', '{eu}'),
  ('nordics', '{eu}'),
  ('north africa', '{mena}'),
  ('north america', '{us,canada}'),
  ('north korea', '{asia_other}'),
  ('north macedonia', '{europe_other}'),
  ('northern ireland', '{uk}'),
  ('norway', '{eu}'),
  ('oceania', '{australia_nz}'),
  ('oman', '{gcc}'),
  ('pacific rim', '{japan,china,hong_kong_macau,taiwan,south_korea,asean,india,asia_other,australia_nz}'),
  ('pakistan', '{asia_other}'),
  ('palestine', '{mena}'),
  ('palestinian territories', '{mena}'),
  ('panama', '{latam}'),
  ('papua new guinea', '{asia_other}'),
  ('paraguay', '{latam}'),
  ('peoples republic of china', '{china}'),
  ('peru', '{latam}'),
  ('philippines', '{asean}'),
  ('poland', '{eu}'),
  ('portugal', '{eu}'),
  ('possessions', '{us}'),
  ('prc', '{china}'),
  ('puerto rico', '{us}'),
  ('qatar', '{gcc}'),
  ('remaining', '{ROW}'),
  ('republic of china', '{taiwan}'),
  ('republic of korea', '{south_korea}'),
  ('republic of south africa', '{africa}'),
  ('rest of world', '{ROW}'),
  ('rest world', '{ROW}'),
  ('rok', '{south_korea}'),
  ('romania', '{eu}'),
  ('row', '{ROW}'),
  ('russia', '{russia_cis}'),
  ('russian federation', '{russia_cis}'),
  ('rwanda', '{africa}'),
  ('san marino', '{eu}'),
  ('saudi arabia', '{gcc}'),
  ('scandinavia', '{eu}'),
  ('scotland', '{uk}'),
  ('sea', '{asean}'),
  ('senegal', '{africa}'),
  ('serbia', '{europe_other}'),
  ('sierra leone', '{africa}'),
  ('singapore', '{asean}'),
  ('slovakia', '{eu}'),
  ('slovenia', '{eu}'),
  ('south africa', '{africa}'),
  ('south america', '{brazil,latam}'),
  ('south asia', '{india,asia_other}'),
  ('south east asia', '{asean}'),
  ('south korea', '{south_korea}'),
  ('southeast asia', '{asean}'),
  ('southeast asian', '{asean}'),
  ('southern africa', '{africa}'),
  ('spain', '{eu}'),
  ('sri lanka', '{asia_other}'),
  ('sub saharan africa', '{africa}'),
  ('sudan', '{mena}'),
  ('suriname', '{latam}'),
  ('swaziland', '{africa}'),
  ('sweden', '{eu}'),
  ('switzerland', '{switzerland}'),
  ('syria', '{mena}'),
  ('taiwan', '{taiwan}'),
  ('tajikistan', '{russia_cis}'),
  ('tanzania', '{africa}'),
  ('thailand', '{asean}'),
  ('timor leste', '{asean}'),
  ('tobago', '{latam}'),
  ('togo', '{africa}'),
  ('trinidad', '{latam}'),
  ('tunisia', '{mena}'),
  ('turkey', '{turkey}'),
  ('turkiye', '{turkey}'),
  ('turkmenistan', '{russia_cis}'),
  ('uae', '{gcc}'),
  ('uganda', '{africa}'),
  ('uk', '{uk}'),
  ('ukraine', '{europe_other}'),
  ('united arab emirates', '{gcc}'),
  ('united kingdom', '{uk}'),
  ('united states', '{us}'),
  ('united states of america', '{us}'),
  ('uruguay', '{latam}'),
  ('us', '{us}'),
  ('us canada', '{us,canada}'),
  ('us eu', '{us,eu}'),
  ('us possessions', '{us}'),
  ('us virgin islands', '{us}'),
  ('usa', '{us}'),
  ('uzbekistan', '{russia_cis}'),
  ('vatican', '{eu}'),
  ('vatican city', '{eu}'),
  ('vatican republic', '{eu}'),
  ('venezuela', '{latam}'),
  ('viet nam', '{asean}'),
  ('vietnam', '{asean}'),
  ('virgin islands', '{us}'),
  ('wales', '{uk}'),
  ('west africa', '{africa}'),
  ('west bank', '{mena}'),
  ('western asian', '{gcc,mena}'),
  ('western europe', '{eu,uk,switzerland}'),
  ('world', '{ALL}'),
  ('world wide', '{ALL}'),
  ('worldwide', '{ALL}'),
  ('ww', '{ALL}'),
  ('yemen', '{mena}'),
  ('zambia', '{africa}'),
  ('zimbabwe', '{africa}')
ON CONFLICT (alias) DO UPDATE SET leaves = EXCLUDED.leaves;

-- ── Normalizer (twin of lib/radar/territory-rights.ts) ─────────────────────

CREATE OR REPLACE FUNCTION public.radar_territory_clean(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT btrim(regexp_replace(
    regexp_replace(
      regexp_replace(
        replace(
          regexp_replace(
            regexp_replace(
              regexp_replace(lower(coalesce(p, '')), '[^a-z0-9 ,;/|()&.''_-]', ' ', 'g'),
            '[.'']', '', 'g'),
          '[_-]', ' ', 'g'),
        '&', ' and '),
      '\(([^()]*\m(including|includes)\M[^()]*)\)', ' ; \1 ; ', 'g'),
    '[()]', ' , ', 'g'),
  '\s+', ' ', 'g'));
$$;

CREATE OR REPLACE FUNCTION public.radar_territory_norm_token(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT btrim(regexp_replace(
    regexp_replace(
      regexp_replace(coalesce(p, ''), '\m[0-9]+\M', ' ', 'g'),
    '\m(the|certain|select|selected|other|all|key|specified|its|and|in|for|with|including|includes|include|only|exclusive|co|nonexclusive|non|rights|right|markets|market|countries|country|territories|territory|region|regions|sar|special|administrative|member|nations|royalties|royalty|profit|share|additional|most|parts|part|some|several|related|adjacent|major|emerging|licensed|jv|joint|venture|commercialization|development|commercial|states|excluding|excludes|exclude|except|outside|overseas)\M', ' ', 'g'),
  '\s+', ' ', 'g'));
$$;

-- Alias lookup: leaves, {ALL}, {ROW}, or NULL. p_word_fallback: a token that is
-- not an alias but says global / worldwide / international means everywhere.
CREATE OR REPLACE FUNCTION public.radar_territory_lookup(p_token text, p_word_fallback boolean DEFAULT true)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  t text := btrim(regexp_replace(coalesce(p_token, ''), '\s+', ' ', 'g'));
  r text[];
BEGIN
  IF t = '' THEN RETURN NULL; END IF;
  SELECT leaves INTO r FROM public.radar_territory_aliases WHERE alias = t;
  IF r IS NOT NULL THEN RETURN r; END IF;
  SELECT leaves INTO r FROM public.radar_territory_aliases WHERE alias = public.radar_territory_norm_token(t);
  IF r IS NOT NULL THEN RETURN r; END IF;
  IF p_word_fallback AND t ~ '\m(global|worldwide|international)\M' THEN RETURN ARRAY['ALL']; END IF;
  RETURN NULL;
END;
$$;

-- One list part ("Japan, South Korea and Taiwan").
CREATE OR REPLACE FUNCTION public.radar_territory_parse_list(
  p_part text, OUT leaves text[], OUT is_all boolean, OUT is_row boolean, OUT unrecognized integer)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  whole text[] := public.radar_territory_lookup(p_part, false);
  tok text;
  r text[];
BEGIN
  leaves := '{}'; is_all := false; is_row := false; unrecognized := 0;
  FOR tok IN
    SELECT btrim(x) FROM unnest(
      CASE WHEN whole IS NULL THEN regexp_split_to_array(coalesce(p_part, ''), ',|/|\+|\mand\M') ELSE ARRAY[p_part] END
    ) AS x WHERE btrim(x) <> ''
  LOOP
    r := CASE WHEN whole IS NOT NULL THEN whole ELSE public.radar_territory_lookup(tok, true) END;
    IF r IS NULL THEN
      IF public.radar_territory_norm_token(tok) <> '' THEN unrecognized := unrecognized + 1; END IF;
      CONTINUE;
    END IF;
    IF r = ARRAY['ALL'] THEN is_all := true;
    ELSIF r = ARRAY['ROW'] THEN is_row := true;
    ELSE leaves := leaves || r;
    END IF;
  END LOOP;
  leaves := public.radar_territory_order(leaves);
END;
$$;

-- One clause: optional base list, optional exclusion list. NULL = nothing usable.
CREATE OR REPLACE FUNCTION public.radar_territory_parse_clause(p_clause text)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  c text := btrim(coalesce(p_clause, ''));
  marked text;
  base record;
  excl record;
  base_leaves text[];
  out_leaves text[];
BEGIN
  IF c = '' THEN RETURN NULL; END IF;
  -- A right of first refusal, an option on a territory or a retained territory is not a grant.
  IF c ~ '\m(retain|retains|retained|rofr|first refusal|first negotiation|potentially|pending|option for)\M' THEN RETURN NULL; END IF;

  -- First exclusion keyword only ('#' never survives radar_territory_clean).
  marked := regexp_replace(c, '\m(excluding|excludes|exclude|except|other than|outside of|outside|ex)\M', '#');
  IF strpos(marked, '#') = 0 THEN
    SELECT * INTO base FROM public.radar_territory_parse_list(c);
    IF base.is_all THEN RETURN public.radar_territory_leaves(); END IF;
    IF cardinality(base.leaves) = 0 THEN RETURN NULL; END IF;
    RETURN base.leaves;
  END IF;

  SELECT * INTO base FROM public.radar_territory_parse_list(split_part(marked, '#', 1));
  SELECT * INTO excl FROM public.radar_territory_parse_list(substr(marked, strpos(marked, '#') + 1));
  IF cardinality(excl.leaves) = 0 THEN
    -- "global excluding <an indication>" is still worldwide; anything else is unreadable.
    IF base.is_all THEN RETURN public.radar_territory_leaves(); END IF;
    IF cardinality(base.leaves) > 0 THEN RETURN base.leaves; END IF;
    RETURN NULL;
  END IF;
  IF base.is_all OR base.is_row THEN base_leaves := public.radar_territory_leaves();
  ELSIF cardinality(base.leaves) > 0 THEN base_leaves := base.leaves;
  ELSIF base.unrecognized = 0 THEN base_leaves := public.radar_territory_leaves();  -- "ex-US"
  ELSE RETURN NULL;
  END IF;
  out_leaves := public.radar_territory_order(ARRAY(SELECT unnest(base_leaves) EXCEPT SELECT unnest(excl.leaves)));
  RETURN CASE WHEN cardinality(out_leaves) > 0 THEN out_leaves END;
END;
$$;

-- A label may carry several clauses ("US co-exclusive; ex-US exclusive", "us|canada").
CREATE OR REPLACE FUNCTION public.radar_territory_parse_label(p_label text)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  cleaned text := public.radar_territory_clean(p_label);
  clause text;
  r text[];
  acc text[] := '{}';
  found boolean := false;
BEGIN
  IF cleaned = '' THEN RETURN NULL; END IF;
  FOR clause IN SELECT x FROM regexp_split_to_table(cleaned, '[;|]') AS x LOOP
    r := public.radar_territory_parse_clause(clause);
    IF r IS NOT NULL THEN found := true; acc := acc || r; END IF;
  END LOOP;
  RETURN CASE WHEN found THEN public.radar_territory_order(acc) END;
END;
$$;

-- Free text is only trusted when the whole list after the keyword is a territory list.
CREATE OR REPLACE FUNCTION public.radar_territory_strict_list(p_raw text)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  cut text := (regexp_split_to_array(coalesce(p_raw, ''),
    '\m(to|for|which|that|under|by|from|on|at|as|until|upon|while|will|would|has|have|is|are|was|were|where|whereas|subject|pursuant|following|after|before|through|via|its|their|his|her|in exchange)\M'))[1];
  toks text[];
  tok text;
  r text[];
  acc text[] := '{}';
BEGIN
  toks := ARRAY(SELECT btrim(x) FROM unnest(regexp_split_to_array(coalesce(cut, ''), ',|/|\+|\mand\M')) AS x WHERE btrim(x) <> '');
  IF cardinality(toks) = 0 OR cardinality(toks) > 8 THEN RETURN NULL; END IF;
  FOREACH tok IN ARRAY toks LOOP
    r := public.radar_territory_lookup(tok, true);
    IF r IS NULL OR r = ARRAY['ROW'] THEN RETURN NULL; END IF;
    acc := acc || CASE WHEN r = ARRAY['ALL'] THEN public.radar_territory_leaves() ELSE r END;
  END LOOP;
  acc := public.radar_territory_order(acc);
  RETURN CASE WHEN cardinality(acc) > 0 THEN acc END;
END;
$$;

-- rights_retained: "X retains rights outside Greater China" -> the deal covers Greater China;
-- "X retains all rights in North America, Europe" -> the deal covers the rest.
CREATE OR REPLACE FUNCTION public.radar_territory_parse_rights_retained(p_raw text)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  s text;
  m text[];
  r text[];
  rest text[];
BEGIN
  IF p_raw IS NULL THEN RETURN NULL; END IF;
  FOR s IN
    SELECT c FROM (SELECT public.radar_territory_clean(x) AS c, o
                   FROM regexp_split_to_table(p_raw, '[.;:' || chr(10) || ']') WITH ORDINALITY AS t(x, o)) q
    WHERE c <> '' ORDER BY o
  LOOP
    m := regexp_match(s, '\mretains? ([a-z ]* )?(outside|excluding|except) (of )?(the )?([a-z ,]{2,120})');
    IF m IS NOT NULL THEN
      r := public.radar_territory_strict_list(m[5]);
      IF r IS NOT NULL THEN RETURN r; END IF;
    END IF;
    m := regexp_match(s, '\mretains? ([a-z ]* )?rights? (in|to|for|within) (the )?([a-z ,]{2,120})');
    IF m IS NOT NULL THEN
      r := public.radar_territory_strict_list(m[4]);
      IF r IS NOT NULL THEN
        rest := public.radar_territory_order(ARRAY(SELECT unnest(public.radar_territory_leaves()) EXCEPT SELECT unnest(r)));
        IF cardinality(rest) > 0 THEN RETURN rest; END IF;
      END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Deal summary text: "exclusive rights in Japan and South Korea", "license outside Greater China".
CREATE OR REPLACE FUNCTION public.radar_territory_parse_deal_text(p_raw text)
RETURNS text[]
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  s text;
  m text[];
  r text[];
  rest text[];
BEGIN
  IF p_raw IS NULL THEN RETURN NULL; END IF;
  FOR s IN
    SELECT c FROM (SELECT public.radar_territory_clean(x) AS c, o
                   FROM regexp_split_to_table(p_raw, '[.;:' || chr(10) || ']') WITH ORDINALITY AS t(x, o)) q
    WHERE c <> '' ORDER BY o
  LOOP
    m := regexp_match(s, '\m(rights|license|licence|territory|territories) (outside of|outside|in|for|within|throughout|of) (the )?([a-z ,]{2,120})');
    CONTINUE WHEN m IS NULL;
    r := public.radar_territory_strict_list(m[4]);
    CONTINUE WHEN r IS NULL;
    IF m[2] IN ('outside', 'outside of') THEN
      rest := public.radar_territory_order(ARRAY(SELECT unnest(public.radar_territory_leaves()) EXCEPT SELECT unnest(r)));
      IF cardinality(rest) > 0 THEN RETURN rest; END IF;
      CONTINUE;
    END IF;
    RETURN r;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Territories one deal grants: territories_included, then territory, then
-- rights_retained, then the deal's own text. leaves NULL = unknown_scope.
CREATE OR REPLACE FUNCTION public.radar_deal_territory_scope(
  p_territory text, p_included text[], p_rights_retained text, p_asset_description text, p_raw_text text,
  OUT leaves text[], OUT source text)
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  lbl text;
  r text[];
  acc text[] := '{}';
  found boolean := false;
BEGIN
  FOREACH lbl IN ARRAY coalesce(p_included, '{}'::text[]) LOOP
    r := public.radar_territory_parse_label(lbl);
    IF r IS NOT NULL THEN found := true; acc := acc || r; END IF;
  END LOOP;
  IF found THEN leaves := public.radar_territory_order(acc); source := 'territories_included'; RETURN; END IF;
  leaves := public.radar_territory_parse_label(p_territory);
  IF leaves IS NOT NULL THEN source := 'territory'; RETURN; END IF;
  leaves := public.radar_territory_parse_rights_retained(p_rights_retained);
  IF leaves IS NOT NULL THEN source := 'rights_retained'; RETURN; END IF;
  leaves := coalesce(public.radar_territory_parse_deal_text(p_asset_description), public.radar_territory_parse_deal_text(p_raw_text));
  IF leaves IS NOT NULL THEN source := 'deal_text'; RETURN; END IF;
  source := NULL;
END;
$$;

-- First word of a company name, lowercase alphanumeric (twin of companyFirstWord()).
CREATE OR REPLACE FUNCTION public.radar_company_first_word(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT split_part(btrim(regexp_replace(lower(coalesce(p, '')), '[^a-z0-9 ]', '', 'g')), ' ', 1);
$$;

-- Twin of isCompanyAcquisition(): the acquired asset is the licensor itself, and the
-- company row behind licensor_id is still the target (not folded into the acquirer).
CREATE OR REPLACE FUNCTION public.radar_is_company_acquisition(
  p_deal_type text, p_asset_name text, p_licensor_name text, p_licensee_name text,
  p_licensor_id uuid, p_licensee_id uuid, p_licensor_company_name text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT lower(coalesce(p_deal_type, '')) = 'acquisition'
     AND p_asset_name IS NOT NULL AND p_licensor_name IS NOT NULL
     AND NOT (p_licensor_id IS NOT NULL AND p_licensee_id IS NOT NULL AND p_licensor_id = p_licensee_id)
     AND p_asset_name !~* '(reverse merger|\mspac\M)'
     AND coalesce(p_licensee_name, '') !~* 'acquisition corp'
     AND length(public.radar_company_first_word(p_asset_name)) >= 4
     AND public.radar_company_first_word(p_asset_name) = public.radar_company_first_word(p_licensor_name)
     AND public.radar_company_first_word(p_licensor_company_name) = public.radar_company_first_word(p_asset_name);
$$;

-- Twin of isSelfHeld(): the program's own company is the licensee (in-license or intra-family deal).
CREATE OR REPLACE FUNCTION public.radar_is_self_held(
  p_licensee_id uuid, p_licensee_name text, p_owner_id uuid, p_owner_name text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT (p_licensee_id IS NOT NULL AND p_owner_id IS NOT NULL AND p_licensee_id = p_owner_id)
      OR (length(public.radar_company_first_word(p_licensee_name)) >= 4
          AND public.radar_company_first_word(p_licensee_name) = public.radar_company_first_word(p_owner_name));
$$;

-- ── Parsed-scope cache ─────────────────────────────────────────────────────
-- Parsing is the expensive part of the refresh (regex work per deal), so each
-- deal's scope is kept with a fingerprint of its territory fields and of the
-- alias table; the refresh only re-parses deals whose fingerprint changed.

CREATE TABLE IF NOT EXISTS public.radar_deal_territory_scope (
  deal_id     uuid PRIMARY KEY REFERENCES public.deals(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  leaves      text[],  -- NULL = unknown_scope
  source      text,
  parsed_at   timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.radar_deal_territory_scope IS
  'Cached radar_deal_territory_scope() per deal, keyed by a fingerprint of the deal''s territory fields and the alias table (migration 219).';
ALTER TABLE public.radar_deal_territory_scope ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access radar_deal_territory_scope" ON public.radar_deal_territory_scope;
CREATE POLICY "Service role full access radar_deal_territory_scope"
  ON public.radar_deal_territory_scope FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ── Ledger ─────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.radar_program_territory_rights (
  program_key         text NOT NULL,
  territory           text NOT NULL,
  status              text NOT NULL CHECK (status IN
                        ('licensed_out', 'optioned', 'co_development', 'acquired', 'non_exclusive', 'retained_by_owner', 'unknown')),
  holder_company_id   uuid,
  holder_name         text,
  deal_id             uuid NOT NULL REFERENCES public.deals(id) ON DELETE CASCADE,
  deal_type           text,
  announced_date      date,
  verification_status text,
  source_url          text,
  -- territories_included | territory | rights_retained | deal_text | acquisition | NULL (unknown_scope)
  scope_source        text,
  -- deal_link (radar_deal_program_links) | deal_ids (partnership refresh) | company_acquisition
  method              text NOT NULL,
  -- When this row last changed.
  as_of               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_key, territory),
  CONSTRAINT radar_program_territory_rights_territory_check
    CHECK (territory = 'unknown_scope' OR territory = ANY (public.radar_territory_leaves()))
);
CREATE INDEX IF NOT EXISTS idx_radar_program_territory_rights_deal ON public.radar_program_territory_rights (deal_id);
COMMENT ON TABLE public.radar_program_territory_rights IS
  'Who holds which territory of a program, from deal evidence (migration 219). Rebuilt by radar_refresh_territory_rights(). A territory with no row has no deal on file: not the same as confirmed available.';
ALTER TABLE public.radar_program_territory_rights ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access radar_program_territory_rights" ON public.radar_program_territory_rights;
CREATE POLICY "Service role full access radar_program_territory_rights"
  ON public.radar_program_territory_rights FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Denormalized for the feed filter and the mandate matcher. NULL = no deal found.
ALTER TABLE public.clinical_assets ADD COLUMN IF NOT EXISTS rights_open_territories text[];
ALTER TABLE public.clinical_assets ADD COLUMN IF NOT EXISTS rights_blocked_territories text[];
ALTER TABLE public.clinical_assets ADD COLUMN IF NOT EXISTS rights_confidence text;
ALTER TABLE public.clinical_assets ADD COLUMN IF NOT EXISTS rights_as_of timestamptz;
ALTER TABLE public.clinical_assets DROP CONSTRAINT IF EXISTS clinical_assets_rights_confidence_check;
ALTER TABLE public.clinical_assets ADD CONSTRAINT clinical_assets_rights_confidence_check
  CHECK (rights_confidence IS NULL OR rights_confidence IN ('deal_evidence', 'unknown_scope')) NOT VALID;
COMMENT ON COLUMN public.clinical_assets.rights_blocked_territories IS
  'Leaf territories not open to a new partner per radar_program_territory_rights (migration 219); every leaf when a deal''s territory is unreadable. NULL = no deal found.';

-- Territories a mandate needs open (leaf vocabulary). Empty = no territory requirement.
ALTER TABLE public.radar_user_mandates ADD COLUMN IF NOT EXISTS rights_open_in text[] NOT NULL DEFAULT '{}';

-- ── Refresh ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.radar_refresh_territory_rights()
RETURNS jsonb
LANGUAGE plpgsql
SET statement_timeout TO '120s'
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run timestamptz := clock_timestamp();
  v_pairs integer;
  v_deals integer;
  v_unknown_deals integer;
  v_upserted integer;
  v_deleted integer;
  v_programs integer;
  v_assets integer;
  v_cleared integer;
  v_parsed integer;
  v_alias_fp text;
BEGIN
  -- 1. program <-> deal evidence.
  DROP TABLE IF EXISTS tmp_tr_pd;
  CREATE TEMP TABLE tmp_tr_pd ON COMMIT DROP AS
  SELECT DISTINCT ON (s.program_key, s.deal_id) s.program_key, s.deal_id, s.method, coalesce(pa.company_id, s.company_id) AS company_id, c.name AS company_name
  FROM (
    SELECT l.program_key, l.deal_id, 'deal_link'::text AS method, l.company_id, 1 AS pri
    FROM public.radar_deal_program_links l
    UNION ALL
    SELECT a.program_key, x.deal_id, 'deal_ids', a.company_id, 2
    FROM public.clinical_assets a
    CROSS JOIN LATERAL unnest(a.deal_ids) AS x(deal_id)
    WHERE a.program_key IS NOT NULL AND a.deal_ids IS NOT NULL AND cardinality(a.deal_ids) > 0
    UNION ALL
    SELECT a.program_key, d.id, 'company_acquisition', a.company_id, 3
    FROM public.deals d
    JOIN public.companies lc ON lc.id = d.licensor_id
    JOIN public.clinical_assets a ON a.company_id = d.licensor_id AND a.program_primary AND a.program_key IS NOT NULL
    WHERE d.deal_type = 'acquisition' AND d.licensor_id IS NOT NULL
      AND public.radar_is_company_acquisition(d.deal_type, d.asset_name, d.licensor_name, d.licensee_name,
                                              d.licensor_id, d.licensee_id, lc.name)
  ) s
  -- The owner is the program's primary row: a program can also hold rows still under the
  -- acquired company, and those must not make the owner look like an outside holder.
  LEFT JOIN public.clinical_assets pa ON pa.program_key = s.program_key AND pa.program_primary
  LEFT JOIN public.companies c ON c.id = coalesce(pa.company_id, s.company_id)
  WHERE s.deal_id IS NOT NULL
  ORDER BY s.program_key, s.deal_id, s.pri, pa.company_id, s.company_id;
  GET DIAGNOSTICS v_pairs = ROW_COUNT;

  -- 2. Eligible deals; their territory scope comes from the cache, re-parsed only when
  --    the deal's territory fields or the alias table changed.
  SELECT md5(coalesce(string_agg(alias || '=' || array_to_string(leaves, ','), ';' ORDER BY alias), ''))
    INTO v_alias_fp FROM public.radar_territory_aliases;

  DROP TABLE IF EXISTS tmp_tr_elig;
  CREATE TEMP TABLE tmp_tr_elig ON COMMIT DROP AS
  SELECT d.id, d.deal_type, d.exclusivity, d.includes_co_development, d.verification_status, d.deal_status,
         d.announced_date, d.licensee_id, d.licensee_name,
         coalesce(nullif(d.source_url, ''), nullif(d.press_release_url, '')) AS source_url,
         md5(v_alias_fp || '|' || coalesce(d.territory, '') || '|' || coalesce(array_to_string(d.territories_included, '|'), '')
             || '|' || coalesce(d.rights_retained, '') || '|' || coalesce(d.asset_description, '') || '|' || coalesce(d.raw_text_excerpt, '')) AS fingerprint
  FROM public.deals d
  WHERE d.id IN (SELECT deal_id FROM tmp_tr_pd)
    AND coalesce(d.is_canonical, true)
    AND NOT coalesce(d.is_synthetic, false)
    AND lower(coalesce(d.verification_status, '')) NOT IN ('rejected', 'flagged');
  GET DIAGNOSTICS v_deals = ROW_COUNT;

  WITH todo AS MATERIALIZED (
    SELECT e.id, e.fingerprint FROM tmp_tr_elig e
    WHERE NOT EXISTS (SELECT 1 FROM public.radar_deal_territory_scope c WHERE c.deal_id = e.id AND c.fingerprint = e.fingerprint)
  )
  INSERT INTO public.radar_deal_territory_scope AS c (deal_id, fingerprint, leaves, source, parsed_at)
  SELECT t.id, t.fingerprint, s.leaves, s.source, v_run
  FROM todo t
  JOIN public.deals d ON d.id = t.id
  CROSS JOIN LATERAL public.radar_deal_territory_scope(
    d.territory, d.territories_included, d.rights_retained, d.asset_description, d.raw_text_excerpt) s
  ON CONFLICT (deal_id) DO UPDATE SET
    fingerprint = EXCLUDED.fingerprint, leaves = EXCLUDED.leaves, source = EXCLUDED.source, parsed_at = EXCLUDED.parsed_at;
  GET DIAGNOSTICS v_parsed = ROW_COUNT;

  DROP TABLE IF EXISTS tmp_tr_deals;
  CREATE TEMP TABLE tmp_tr_deals ON COMMIT DROP AS
  SELECT e.id, e.deal_type, e.verification_status, e.announced_date, e.licensee_id, e.licensee_name, e.source_url,
         lower(coalesce(e.deal_status, '')) IN ('terminated', 'expired') AS inactive,
         CASE lower(coalesce(e.deal_type, ''))
           WHEN 'acquisition' THEN 'acquired'
           WHEN 'license' THEN CASE WHEN lower(coalesce(e.exclusivity, '')) = 'non_exclusive' THEN 'non_exclusive' ELSE 'licensed_out' END
           WHEN 'option' THEN CASE WHEN lower(coalesce(e.exclusivity, '')) = 'non_exclusive' THEN 'non_exclusive' ELSE 'optioned' END
           WHEN 'collaboration' THEN CASE WHEN lower(coalesce(e.exclusivity, '')) = 'non_exclusive' THEN 'non_exclusive'
                                          WHEN coalesce(e.includes_co_development, false) THEN 'co_development' ELSE 'licensed_out' END
           WHEN 'co_development' THEN CASE WHEN lower(coalesce(e.exclusivity, '')) = 'non_exclusive' THEN 'non_exclusive' ELSE 'co_development' END
           WHEN 'co_promotion' THEN CASE WHEN lower(coalesce(e.exclusivity, '')) = 'non_exclusive' THEN 'non_exclusive' ELSE 'co_development' END
         END AS status,
         c.leaves, c.source
  FROM tmp_tr_elig e
  JOIN public.radar_deal_territory_scope c ON c.deal_id = e.id;
  SELECT count(*) INTO v_unknown_deals FROM tmp_tr_deals WHERE leaves IS NULL AND status IS NOT NULL;

  -- 3. Candidate (program, territory) rows; the best per territory wins:
  --    closed statuses > non-exclusive > returned; verified > pending; a license
  --    beats the owner's acquisition (the licensee keeps its territory); newest first.
  DROP TABLE IF EXISTS tmp_tr_best;
  CREATE TEMP TABLE tmp_tr_best ON COMMIT DROP AS
  SELECT DISTINCT ON (c.program_key, c.territory) c.*
  FROM (
    SELECT pd.program_key, t.territory,
           CASE WHEN dd.inactive THEN 'retained_by_owner' ELSE dd.status END AS status,
           CASE WHEN dd.inactive THEN NULL ELSE dd.licensee_id END AS holder_company_id,
           CASE WHEN dd.inactive THEN NULL ELSE dd.licensee_name END AS holder_name,
           dd.id AS deal_id, dd.deal_type, dd.announced_date, dd.verification_status, dd.source_url,
           CASE WHEN dd.leaves IS NOT NULL THEN dd.source WHEN dd.status = 'acquired' THEN 'acquisition' END AS scope_source,
           pd.method
    FROM tmp_tr_pd pd
    JOIN tmp_tr_deals dd ON dd.id = pd.deal_id
    CROSS JOIN LATERAL unnest(
      CASE WHEN dd.leaves IS NOT NULL THEN dd.leaves
           WHEN dd.status = 'acquired' THEN public.radar_territory_leaves()
           WHEN dd.inactive THEN '{}'::text[]
           ELSE ARRAY['unknown_scope'] END) AS t(territory)
    WHERE dd.status IS NOT NULL
      -- The owner as licensee (in-license, intra-family deal) says nothing about other holders.
      AND NOT public.radar_is_self_held(dd.licensee_id, dd.licensee_name, pd.company_id, pd.company_name)
  ) c
  ORDER BY c.program_key, c.territory,
           CASE WHEN c.status IN ('licensed_out', 'optioned', 'co_development', 'acquired') THEN 0
                WHEN c.status = 'non_exclusive' THEN 1 ELSE 2 END,
           CASE WHEN lower(coalesce(c.verification_status, '')) = 'verified' THEN 0 ELSE 1 END,
           CASE WHEN c.status = 'acquired' THEN 1 ELSE 0 END,
           c.announced_date DESC NULLS LAST,
           c.deal_id;
  CREATE UNIQUE INDEX ON tmp_tr_best (program_key, territory);

  -- 4. Ledger: write changes only, drop rows with no evidence left.
  INSERT INTO public.radar_program_territory_rights AS r
    (program_key, territory, status, holder_company_id, holder_name, deal_id, deal_type, announced_date,
     verification_status, source_url, scope_source, method, as_of)
  SELECT b.program_key, b.territory, b.status, b.holder_company_id, b.holder_name, b.deal_id, b.deal_type, b.announced_date,
         b.verification_status, b.source_url, b.scope_source, b.method, v_run
  FROM tmp_tr_best b
  LEFT JOIN public.radar_program_territory_rights x ON x.program_key = b.program_key AND x.territory = b.territory
  -- New or changed rows only: one hash join instead of ~80k conflict probes on a steady-state run.
  WHERE x.program_key IS NULL
     OR (x.status, x.holder_company_id, x.holder_name, x.deal_id, x.deal_type, x.announced_date,
         x.verification_status, x.source_url, x.scope_source, x.method)
        IS DISTINCT FROM
        (b.status, b.holder_company_id, b.holder_name, b.deal_id, b.deal_type, b.announced_date,
         b.verification_status, b.source_url, b.scope_source, b.method)
  ON CONFLICT (program_key, territory) DO UPDATE SET
    status = EXCLUDED.status, holder_company_id = EXCLUDED.holder_company_id, holder_name = EXCLUDED.holder_name,
    deal_id = EXCLUDED.deal_id, deal_type = EXCLUDED.deal_type, announced_date = EXCLUDED.announced_date,
    verification_status = EXCLUDED.verification_status, source_url = EXCLUDED.source_url,
    scope_source = EXCLUDED.scope_source, method = EXCLUDED.method, as_of = EXCLUDED.as_of
  WHERE (r.status, r.holder_company_id, r.holder_name, r.deal_id, r.deal_type, r.announced_date,
         r.verification_status, r.source_url, r.scope_source, r.method)
        IS DISTINCT FROM
        (EXCLUDED.status, EXCLUDED.holder_company_id, EXCLUDED.holder_name, EXCLUDED.deal_id, EXCLUDED.deal_type,
         EXCLUDED.announced_date, EXCLUDED.verification_status, EXCLUDED.source_url, EXCLUDED.scope_source, EXCLUDED.method);
  GET DIAGNOSTICS v_upserted = ROW_COUNT;

  DELETE FROM public.radar_program_territory_rights r
  WHERE NOT EXISTS (SELECT 1 FROM tmp_tr_best b WHERE b.program_key = r.program_key AND b.territory = r.territory);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  -- 5. Per-program summary onto clinical_assets (every row of the program; changed rows only).
  DROP TABLE IF EXISTS tmp_tr_sum;
  CREATE TEMP TABLE tmp_tr_sum ON COMMIT DROP AS
  SELECT program_key,
         CASE WHEN bool_or(territory = 'unknown_scope' AND status IN ('licensed_out', 'optioned', 'co_development', 'acquired'))
              THEN public.radar_territory_leaves()
              ELSE public.radar_territory_order(array_agg(territory) FILTER (
                     WHERE territory <> 'unknown_scope' AND status IN ('licensed_out', 'optioned', 'co_development', 'acquired')))
         END AS blocked,
         CASE WHEN bool_or(territory = 'unknown_scope' AND status IN ('licensed_out', 'optioned', 'co_development', 'acquired'))
              THEN 'unknown_scope' ELSE 'deal_evidence' END AS confidence
  FROM tmp_tr_best
  GROUP BY program_key;
  CREATE UNIQUE INDEX ON tmp_tr_sum (program_key);
  SELECT count(*) INTO v_programs FROM tmp_tr_sum;

  UPDATE public.clinical_assets a
     SET rights_blocked_territories = s.blocked,
         rights_open_territories = public.radar_territory_order(
           ARRAY(SELECT unnest(public.radar_territory_leaves()) EXCEPT SELECT unnest(s.blocked))),
         rights_confidence = s.confidence,
         rights_as_of = v_run
    FROM tmp_tr_sum s
   WHERE a.program_key = s.program_key
     AND (a.rights_blocked_territories, a.rights_confidence) IS DISTINCT FROM (s.blocked, s.confidence);
  GET DIAGNOSTICS v_assets = ROW_COUNT;

  UPDATE public.clinical_assets a
     SET rights_blocked_territories = NULL, rights_open_territories = NULL, rights_confidence = NULL, rights_as_of = NULL
   WHERE a.rights_confidence IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM tmp_tr_sum s WHERE s.program_key = a.program_key);
  GET DIAGNOSTICS v_cleared = ROW_COUNT;

  RETURN jsonb_build_object(
    'program_deal_pairs', v_pairs,
    'eligible_deals', v_deals,
    'deals_parsed', v_parsed,
    'unknown_scope_deals', v_unknown_deals,
    'programs', v_programs,
    'ledger_rows_written', v_upserted,
    'ledger_rows_deleted', v_deleted,
    'asset_rows_updated', v_assets,
    'asset_rows_cleared', v_cleared,
    'ms', round(extract(epoch FROM clock_timestamp() - v_run) * 1000)
  );
END;
$$;

-- ── Per-program view ───────────────────────────────────────────────────────

CREATE OR REPLACE VIEW public.radar_program_territory_summary
WITH (security_invoker = true) AS
SELECT r.program_key,
       CASE WHEN bool_or(r.territory = 'unknown_scope' AND r.status IN ('licensed_out', 'optioned', 'co_development', 'acquired'))
            THEN '{}'::text[]
            ELSE public.radar_territory_order(ARRAY(
              SELECT unnest(public.radar_territory_leaves())
              EXCEPT SELECT unnest(array_agg(r.territory) FILTER (
                WHERE r.status IN ('licensed_out', 'optioned', 'co_development', 'acquired'))))) END AS open_territories,
       coalesce(jsonb_object_agg(r.territory, jsonb_build_object(
         'status', r.status, 'holder', r.holder_name, 'holder_company_id', r.holder_company_id,
         'deal_id', r.deal_id, 'announced_date', r.announced_date, 'verification_status', r.verification_status,
         'source_url', r.source_url))
         FILTER (WHERE r.status IN ('licensed_out', 'optioned', 'co_development', 'acquired')), '{}'::jsonb) AS held_territories,
       CASE WHEN bool_or(r.territory = 'unknown_scope' AND r.status IN ('licensed_out', 'optioned', 'co_development', 'acquired'))
            THEN 'unknown_scope' ELSE 'deal_evidence' END AS rights_confidence,
       max(r.as_of) AS as_of
FROM public.radar_program_territory_rights r
GROUP BY r.program_key;
COMMENT ON VIEW public.radar_program_territory_summary IS
  'Per-program open territories, held territories and confidence (migration 219). Programs with no row: no deal found (not confirmed available).';

-- ── Access: service role only ──────────────────────────────────────────────

REVOKE ALL ON public.radar_program_territory_summary FROM anon, authenticated;
GRANT SELECT ON public.radar_program_territory_summary TO service_role;
REVOKE ALL ON public.radar_territory_aliases FROM anon, authenticated;
REVOKE ALL ON public.radar_program_territory_rights FROM anon, authenticated;
REVOKE ALL ON public.radar_deal_territory_scope FROM anon, authenticated;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'radar_territory_leaves()', 'radar_territory_order(text[])', 'radar_territory_clean(text)',
    'radar_territory_norm_token(text)', 'radar_territory_lookup(text, boolean)', 'radar_territory_parse_list(text)',
    'radar_territory_parse_clause(text)', 'radar_territory_parse_label(text)', 'radar_territory_strict_list(text)',
    'radar_territory_parse_rights_retained(text)', 'radar_territory_parse_deal_text(text)',
    'radar_deal_territory_scope(text, text[], text, text, text)', 'radar_company_first_word(text)',
    'radar_is_company_acquisition(text, text, text, text, uuid, uuid, text)', 'radar_is_self_held(uuid, text, uuid, text)',
    'radar_refresh_territory_rights()'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END;
$$;
