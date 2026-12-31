create table if not exists public."Leads_autoscrape_nonpremium" (
  like public."Leads_autoscrape" including all
);

create table if not exists public."Leads_autoscrape_yellow_nonpremium" (
  like public."Leads_autoscrape_yellow" including all
);

alter table public."Leads_autoscrape_nonpremium" enable row level security;
alter table public."Leads_autoscrape_yellow_nonpremium" enable row level security;
