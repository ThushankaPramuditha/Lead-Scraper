-- One list of every saved lead, plus who owns each person and whether they were
-- contacted. Only adds a table and a view; the lead tables are not changed.
begin;

-- One row per person, not per saved lead: somebody contacted for one product shows
-- as contacted everywhere, also after their lead moves to another table.
create table public.lead_tracking (
  person_key text primary key,
  owner_email text,
  contacted_at timestamptz,
  contacted_by text,
  updated_at timestamptz not null default now()
);

alter table public.lead_tracking enable row level security;

create view public.all_leads with (security_invoker = true) as
with leads as (
  select 'Leads_autoscrape' as source_table, id, 'product' as kind, product_name as product_name,
      false as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape"
  union all
  select 'Leads_autoscrape_yellow' as source_table, id, 'product' as kind, product_name as product_name,
      false as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_yellow"
  union all
  select 'Leads_autoscrape_nonpremium' as source_table, id, 'product' as kind, product_name as product_name,
      false as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_nonpremium"
  union all
  select 'Leads_autoscrape_yellow_nonpremium' as source_table, id, 'product' as kind, product_name as product_name,
      false as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_yellow_nonpremium"
  union all
  select 'Leads_autoscrape_donotfunnel' as source_table, id, 'product' as kind, product_name as product_name,
      true as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_donotfunnel"
  union all
  select 'Leads_autoscrape_donotfunnel_yellow' as source_table, id, 'product' as kind, product_name as product_name,
      true as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_donotfunnel_yellow"
  union all
  select 'Leads_autoscrape_donotfunnel_nonpremium' as source_table, id, 'product' as kind, product_name as product_name,
      true as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_donotfunnel_nonpremium"
  union all
  select 'Leads_autoscrape_donotfunnel_yellow_nonpremium' as source_table, id, 'product' as kind, product_name as product_name,
      true as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_donotfunnel_yellow_nonpremium"
  union all
  select 'Leads_autoscrape_followers' as source_table, id, 'follower' as kind, company as product_name,
      false as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_followers"
  union all
  select 'Leads_autoscrape_donotfunnel_followers' as source_table, id, 'follower' as kind, company as product_name,
      true as do_not_funnel, batch, full_name, job_title, company_name, location, linkedin_url, linkedin_username,
      linkedin_profile_picture_url, linkedin_email, linkedin_enrichment_status, lead_score
    from public."Leads_autoscrape_donotfunnel_followers"
), jobs as (
  select id::text as id, created_at from public.scrape_jobs
  union all
  select id::text, created_at from public.follower_scrape_jobs
), keyed as (
  select *, coalesce(
      nullif(linkedin_username, ''), nullif(linkedin_url, ''), source_table || ':' || id
    ) as person_key
  from leads
)
select
  keyed.*,
  jobs.created_at as scraped_at,
  concat_ws(' ', full_name, job_title, company_name, product_name, location) as search_text,
  tracking.owner_email,
  tracking.contacted_at,
  tracking.contacted_by
from keyed
left join jobs on jobs.id = keyed.batch
left join public.lead_tracking as tracking on tracking.person_key = keyed.person_key;

-- New views are readable with the public key unless this is taken away.
revoke all on public.lead_tracking, public.all_leads from anon, authenticated;
grant select, insert, update, delete on public.lead_tracking to service_role;
grant select on public.all_leads to service_role;

commit;
