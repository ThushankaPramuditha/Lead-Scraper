-- Follower scraping lives in its own tables so the product scrape pipeline is untouched.
-- Run this once before using the /followers section.

-- 1. Lead rows for follower scrapes.
-- Mirrors Leads_autoscrape, minus product_id / product_name / peeranalyst_link,
-- plus "company" (the followed company) and "company_urn".
-- Note: the existing "company_name" column still holds the lead's own employer.
create table if not exists public."Leads_autoscrape_followers" (
  like public."Leads_autoscrape" including all
);

alter table public."Leads_autoscrape_followers"
  drop column if exists product_id,
  drop column if exists product_name,
  drop column if exists peeranalyst_link;

alter table public."Leads_autoscrape_followers"
  add column if not exists company text null,
  add column if not exists company_urn text null;

alter table public."Leads_autoscrape_followers" enable row level security;

create index if not exists leads_autoscrape_followers_batch_idx
  on public."Leads_autoscrape_followers" (batch);

-- 2. Job queue for follower scrapes.
-- Same shape as scrape_jobs, with the product columns swapped for company columns.
create table if not exists public.follower_scrape_jobs (
  id uuid primary key,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  created_by_user_id uuid null,
  created_by_email text null,
  status text not null,
  phase text not null,
  search_url text not null,
  company text not null,
  company_urn text null,
  do_not_funnel boolean not null default false,
  sender_choice text not null,
  org_unit_id text not null default '89701',
  selected_account_id text null,
  selected_account_label text null,
  list_id text null,
  stats jsonb not null default '{}'::jsonb,
  step_counts jsonb not null default '{}'::jsonb,
  error_message text null,
  webhook_status text not null default 'pending',
  webhook_response_status integer null,
  webhook_delivered_at timestamptz null,
  active_guard boolean not null default true
);

create index if not exists follower_scrape_jobs_created_at_idx
  on public.follower_scrape_jobs (created_at desc);

create unique index if not exists follower_scrape_jobs_single_active_idx
  on public.follower_scrape_jobs (active_guard)
  where status in ('running');
