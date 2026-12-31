create table if not exists public.scrape_jobs (
  id uuid primary key,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  created_by_user_id uuid null,
  created_by_email text null,
  status text not null,
  phase text not null,
  search_url text not null,
  product_id text not null,
  product_name text null,
  peeranalyst_link text null,
  do_not_funnel boolean not null default false,
  sender_choice text not null default 'random',
  org_unit_id text not null default '89701',
  selected_account_id text null,
  selected_account_label text null,
  list_id text null,
  workflow_run_id text null,
  stats jsonb not null default '{}'::jsonb,
  step_counts jsonb not null default '{}'::jsonb,
  error_message text null,
  webhook_status text not null default 'pending',
  webhook_response_status integer null,
  webhook_delivered_at timestamptz null,
  active_guard boolean not null default true
);

create index if not exists scrape_jobs_created_at_idx
  on public.scrape_jobs (created_at desc);

create unique index if not exists scrape_jobs_single_active_idx
  on public.scrape_jobs (active_guard)
  where status in ('running');
