-- 223 (Dec 24 2026): 22 public tables had RLS off, so the browser anon key could read AND write them
-- (incl. radar_launch_email_sends, shape_reports, brief_topups). All app callers use the service role,
-- which bypasses RLS. Enabling RLS with no policies = deny for anon/authenticated.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
