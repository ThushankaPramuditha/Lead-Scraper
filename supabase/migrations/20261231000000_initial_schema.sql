-- Complete schema for a NEW, empty Supabase project.
-- Replaces running the separate files in /sql one by one. Do not run it on the
-- existing live project.
--
-- The app reads and writes these tables only from the server, with the service
-- role key. Row level security is on with no policies, so the public (anon) key
-- and signed-in users cannot read lead data directly.

begin;

-- 1. Products shown in the scrape wizard -------------------------------------
-- The names with spaces and capitals are what the app queries.
create table public."PeerAnalyst Links" (
  "Product ID" text primary key,
  "Product Name" text not null,
  "PeerAnalyst link" text,
  logo_image_url text,
  category text
);

create index peeranalyst_links_product_name_idx
  on public."PeerAnalyst Links" ("Product Name");

-- 2. Leads -------------------------------------------------------------------
-- The app assigns id itself (highest id + 1), so it is not an identity column.
create table public."Leads_autoscrape" (
  id bigint primary key,
  created_at timestamptz not null default now(),
  product_id text,
  product_name text,
  peeranalyst_link text,
  first_name text,
  last_name text,
  full_name text,
  linkedin_url text,
  sales_navigator_url text,
  job_title text,
  open_profile boolean default false,
  location text,
  company_name text,
  country text,
  connections text,
  premium_account boolean,
  lead_score integer default 0,
  sender_id text,
  batch text, -- id of the scrape job that saved the lead
  linkedin_username text,
  linkedin_enrichment_status text, -- success, failed or skipped
  linkedin_enrichment_error text,
  linkedin_enriched_at timestamptz,
  linkedin_fullname text,
  linkedin_first_name text,
  linkedin_last_name text,
  linkedin_headline text,
  linkedin_public_identifier text,
  linkedin_profile_url text,
  linkedin_profile_picture_url text,
  linkedin_about text,
  linkedin_location_data jsonb,
  linkedin_creator_hashtags jsonb,
  linkedin_is_creator boolean,
  linkedin_is_influencer boolean,
  linkedin_is_premium boolean,
  linkedin_open_to_work boolean,
  linkedin_created_timestamp bigint,
  linkedin_show_follower_count boolean,
  linkedin_background_picture_url text,
  linkedin_memorialized boolean,
  linkedin_is_top_voice boolean,
  linkedin_primary_locale text,
  linkedin_urn text,
  linkedin_follower_count bigint,
  linkedin_connection_count bigint,
  linkedin_current_company text,
  linkedin_current_company_urn text,
  linkedin_current_company_url text,
  linkedin_current_company_logo_url text,
  linkedin_top_education_school jsonb,
  linkedin_is_verified boolean,
  linkedin_top_skills jsonb,
  linkedin_email text,
  linkedin_experience_data jsonb,
  linkedin_education_data jsonb,
  linkedin_featured_data jsonb,
  linkedin_causes_data jsonb,
  linkedin_extra_sections_data jsonb,
  raw_enrichment_data jsonb
);

-- Leads of one job, in id order.
create index on public."Leads_autoscrape" (batch, id);
-- Finding a person who was already scraped, most recent first.
create index on public."Leads_autoscrape" (linkedin_username, linkedin_enriched_at desc);

-- Same structure for each product colour, geography and funnel choice.
create table public."Leads_autoscrape_yellow"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_nonpremium"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_yellow_nonpremium"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_donotfunnel"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_donotfunnel_yellow"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_donotfunnel_nonpremium"
  (like public."Leads_autoscrape" including all);
create table public."Leads_autoscrape_donotfunnel_yellow_nonpremium"
  (like public."Leads_autoscrape" including all);

-- Follower leads belong to a followed company instead of a product.
-- "company" is the followed company; "company_name" is the lead's employer.
create table public."Leads_autoscrape_followers"
  (like public."Leads_autoscrape" including all);
alter table public."Leads_autoscrape_followers"
  drop column product_id,
  drop column product_name,
  drop column peeranalyst_link,
  add column company text,
  add column company_urn text;
create table public."Leads_autoscrape_donotfunnel_followers"
  (like public."Leads_autoscrape_followers" including all);

-- 3. Job queues --------------------------------------------------------------
create table public.scrape_jobs (
  id uuid primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by_user_id uuid,
  created_by_email text,
  status text not null,
  phase text not null,
  search_url text not null,
  product_id text not null,
  product_name text,
  peeranalyst_link text,
  do_not_funnel boolean not null default false,
  sender_choice text not null default 'random',
  org_unit_id text not null default '89701',
  selected_account_id text,
  selected_account_label text,
  list_id text,
  workflow_run_id text,
  stats jsonb not null default '{}'::jsonb,
  step_counts jsonb not null default '{}'::jsonb,
  error_message text,
  webhook_status text not null default 'pending',
  webhook_response_status integer,
  webhook_delivered_at timestamptz,
  active_guard boolean not null default true
);

create table public.follower_scrape_jobs (
  id uuid primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by_user_id uuid,
  created_by_email text,
  status text not null,
  phase text not null,
  search_url text not null,
  company text not null,
  company_urn text,
  do_not_funnel boolean not null default false,
  sender_choice text not null,
  org_unit_id text not null default '89701',
  selected_account_id text,
  selected_account_label text,
  list_id text,
  stats jsonb not null default '{}'::jsonb,
  step_counts jsonb not null default '{}'::jsonb,
  error_message text,
  webhook_status text not null default 'pending',
  webhook_response_status integer,
  webhook_delivered_at timestamptz,
  active_guard boolean not null default true
);

create index scrape_jobs_created_at_idx
  on public.scrape_jobs (created_at desc);
create index follower_scrape_jobs_created_at_idx
  on public.follower_scrape_jobs (created_at desc);

-- Only one job per queue may run at a time. The workers look for these index
-- names in error messages, so do not rename them.
create unique index scrape_jobs_single_active_idx
  on public.scrape_jobs (active_guard) where status = 'running';
create unique index follower_scrape_jobs_single_active_idx
  on public.follower_scrape_jobs (active_guard) where status = 'running';

-- 4. Access ------------------------------------------------------------------
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'PeerAnalyst Links',
    'Leads_autoscrape',
    'Leads_autoscrape_yellow',
    'Leads_autoscrape_nonpremium',
    'Leads_autoscrape_yellow_nonpremium',
    'Leads_autoscrape_donotfunnel',
    'Leads_autoscrape_donotfunnel_yellow',
    'Leads_autoscrape_donotfunnel_nonpremium',
    'Leads_autoscrape_donotfunnel_yellow_nonpremium',
    'Leads_autoscrape_followers',
    'Leads_autoscrape_donotfunnel_followers',
    'scrape_jobs',
    'follower_scrape_jobs'
  ] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format(
      'grant select, insert, update, delete on public.%I to service_role',
      table_name
    );
  end loop;
end
$$;

commit;
