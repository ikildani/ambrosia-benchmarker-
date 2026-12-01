-- 206: provenance for deals.target fills and normalizations (scripts/deal-target-backfill.ts).
--
-- deals.target was empty on 3,926 of 5,600 rows (Dec 1 2026) and written in many spellings
-- ('HER2', 'HER-2', 'ERBB2'). The backfill:
--   * normalizes resolvable existing values to '<familiar name> (<HGNC symbols>)', e.g.
--     'HER2 (ERBB2)'. The familiar text stays first, so text matching on the old value still works;
--   * fills empty values only from a source with high precision: ChEMBL curated mechanisms of the
--     deal's drug, or a targeting phrase in the deal's own asset name / mechanism text (50/50 on a
--     hand sample). Targets inferred from linked programs alone (about 84 % precise) are NOT written.
--
-- One row per changed deal. previous_target keeps the value before the first change, so every
-- change is reversible:
--   update deals d set target = p.previous_target from deal_target_provenance p where p.deal_id = d.id;
-- target_key / target_family are the stable grouping keys the radar buyer-demand features read.

create table if not exists public.deal_target_provenance (
  deal_id uuid primary key references public.deals(id) on delete cascade,
  previous_target text,
  target text not null,
  genes text[] not null default '{}',
  labels text[] not null default '{}',
  target_key text not null,
  target_family text,
  action text not null check (action in ('fill', 'normalize')),
  source text not null check (source in ('normalized', 'chembl', 'text_name', 'text_moa', 'program')),
  agreeing text[] not null default '{}',
  confidence text not null check (confidence in ('high', 'medium')),
  evidence text,
  method_version text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists deal_target_provenance_key_idx on public.deal_target_provenance (target_key);
create index if not exists deal_target_provenance_family_idx on public.deal_target_provenance (target_family);

alter table public.deal_target_provenance enable row level security;
-- Service role only (no policies): internal provenance, read by cron/backtest code with the service key.

comment on table public.deal_target_provenance is 'Provenance of deals.target fills / normalizations (migration 206). previous_target restores the original value.';
