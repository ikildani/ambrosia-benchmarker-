-- 222 (Dec 24 2026): SECURITY DEFINER RPCs owned by postgres were executable by anon/authenticated via
-- /rest/v1/rpc. execute_readonly_query ran any SELECT/WITH text as postgres (auth.users, billing, any
-- definer function). Every app caller uses createServiceClient(), so only service_role keeps EXECUTE.
-- is_team_admin / user_team_ids are left alone (RLS policies call them); trigger functions untouched.
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.execute_readonly_query(text)',
    'public.insert_deal_if_not_exists(text, text, date, text, jsonb)',
    'public.link_anonymous_to_user(uuid, text)',
    'public.increment_session_calculations(uuid)',
    'public.increment_session_paywall_hits(uuid)',
    'public.calculate_company_data_quality(uuid)',
    'public.refresh_company_deal_stats(uuid)',
    'public.update_company_deal_stats(uuid)'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
