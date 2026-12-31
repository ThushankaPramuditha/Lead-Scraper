-- Searches that the worker queues again every week. Only adds a new table, so it
-- is also safe to run on an existing project.
begin;

create table public.weekly_searches (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by_user_id uuid,
  created_by_email text,
  enabled boolean not null default true,
  job_settings jsonb not null, -- everything needed to create the job again
  dedupe_key text not null unique, -- the same search and product repeats only once
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_job_id uuid,
  last_error text
);

create index weekly_searches_due_idx on public.weekly_searches (next_run_at) where enabled;

alter table public.weekly_searches enable row level security;
revoke all on public.weekly_searches from anon, authenticated;
grant select, insert, update, delete on public.weekly_searches to service_role;

commit;
