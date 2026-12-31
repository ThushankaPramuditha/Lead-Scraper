-- For a database created BEFORE supabase/migrations/20261231000000_initial_schema.sql.
-- Run once, before deploying the duplicate check. A new project does not need it.
--
-- Indexes keep the "do we already have this person?" lookup fast, and leads whose
-- profile could not be fetched are now stored with an empty score.
-- On very large tables, building an index briefly blocks writes: run it while no
-- job is running.
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'Leads_autoscrape',
    'Leads_autoscrape_yellow',
    'Leads_autoscrape_nonpremium',
    'Leads_autoscrape_yellow_nonpremium',
    'Leads_autoscrape_donotfunnel',
    'Leads_autoscrape_donotfunnel_yellow',
    'Leads_autoscrape_donotfunnel_nonpremium',
    'Leads_autoscrape_donotfunnel_yellow_nonpremium',
    'Leads_autoscrape_followers',
    'Leads_autoscrape_donotfunnel_followers'
  ] loop
    if to_regclass(format('public.%I', table_name)) is not null then
      execute format('alter table public.%I alter column lead_score drop not null', table_name);
      execute format(
        'create index if not exists %I on public.%I (linkedin_username, linkedin_enriched_at desc)',
        lower(table_name) || '_known_idx', table_name
      );
      execute format(
        'create index if not exists %I on public.%I (batch, id)',
        lower(table_name) || '_job_idx', table_name
      );
    end if;
  end loop;
end
$$;
