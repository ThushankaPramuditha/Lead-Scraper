-- Lets several jobs run at the same time. Safe to run on an existing project: it only
-- removes the rule "one running job per queue"; no data changes. The worker decides how
-- many jobs run (MAX_PARALLEL_JOBS) and keeps jobs that share a LinkedIn account apart.
-- Deploy the new worker first: the old one relies on this rule.
begin;

drop index if exists public.scrape_jobs_single_active_idx;
drop index if exists public.follower_scrape_jobs_single_active_idx;

commit;
