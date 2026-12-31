-- Run once in the Supabase SQL editor before queueing a DO NOT FUNNEL scrape.
-- Each destination clones the complete structure of its normal autoscrape
-- counterpart, including columns, defaults, constraints, and indexes.

begin;

create table if not exists public."Leads_autoscrape_donotfunnel" (
  like public."Leads_autoscrape" including all
);

create table if not exists public."Leads_autoscrape_donotfunnel_yellow" (
  like public."Leads_autoscrape_yellow" including all
);

create table if not exists public."Leads_autoscrape_donotfunnel_nonpremium" (
  like public."Leads_autoscrape_nonpremium" including all
);

create table if not exists public."Leads_autoscrape_donotfunnel_yellow_nonpremium" (
  like public."Leads_autoscrape_yellow_nonpremium" including all
);

create table if not exists public."Leads_autoscrape_donotfunnel_followers" (
  like public."Leads_autoscrape_followers" including all
);

-- LIKE does not copy row-level-security state. These tables live in Supabase's
-- exposed public schema, so enable RLS independently on every clone.
alter table public."Leads_autoscrape_donotfunnel" enable row level security;
alter table public."Leads_autoscrape_donotfunnel_yellow" enable row level security;
alter table public."Leads_autoscrape_donotfunnel_nonpremium" enable row level security;
alter table public."Leads_autoscrape_donotfunnel_yellow_nonpremium" enable row level security;
alter table public."Leads_autoscrape_donotfunnel_followers" enable row level security;

-- Persist the routing choice so workers, retries, previews, exports, and
-- webhooks all use the same destination for the lifetime of the job.
alter table public.scrape_jobs
  add column if not exists do_not_funnel boolean not null default false;

alter table public.follower_scrape_jobs
  add column if not exists do_not_funnel boolean not null default false;

commit;
