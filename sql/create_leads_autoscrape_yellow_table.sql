create table if not exists public."Leads_autoscrape_yellow" (
  like public."Leads_autoscrape" including all
);
