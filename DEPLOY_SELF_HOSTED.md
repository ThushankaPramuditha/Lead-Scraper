# Self-Hosted Deploy

This app now runs as two long-lived Node processes on your server:

- `heyreach-web`: the Next.js UI and API on port `3000`
- `heyreach-worker`: the background scrape queue worker

Use a reverse proxy in front of the web process and run exactly one worker process.

## 1. Point the domain

Create an `A` record for `heyreach-scraper.weareteamrocket.com` pointing to your server's public IPv4 address.

If you use IPv6, also create an `AAAA` record.

## 2. Prepare the server

These commands assume Ubuntu:

```bash
sudo apt update
sudo apt install -y nginx certbot python3-certbot-nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs build-essential
sudo npm install -g pm2
node -v
npm -v
```

`next@16.1.6` requires Node.js `20.9.0+`, so Node `22 LTS` is a good target.

## 3. Get the code

```bash
cd /var/www
sudo mkdir -p heyreach-scraper
sudo chown "$USER":"$USER" heyreach-scraper
cd heyreach-scraper
git clone <YOUR_REPO_URL> .
git fetch origin
git checkout main
```

## 4. Add environment variables

```bash
cp .env.example .env
nano .env
```

Fill in:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_SECRET`
- `HEYREACH_EMAIL`
- `HEYREACH_PASSWORD`
- `HEYREACH_API_KEY`
- `HEYREACH_ORG_UNIT_ID`
- `RAPIDAPI_KEY`
- `GOLOGIN_API_KEY`

Optional:

- `JOB_COMPLETE_WEBHOOK_URL` (gets a summary of every finished job; when empty, nothing is sent)
- `MAX_PARALLEL_JOBS` (how many jobs run at the same time, 1 to 10; defaults to `3`)
- `JOB_WORKER_POLL_INTERVAL_MS`
- `JOB_STALE_RUNNING_JOB_MS`
- `FOLLOWER_SALESNAV_CHUNK_LIMIT` (defaults to `2500`)
- `FOLLOWER_SALESNAV_CHUNK_COOLDOWN_MS` (defaults to and cannot be lower than `900000`, or 15 minutes)

## 5. Install dependencies and build

```bash
npm install
npm run build
```

## 6. Make sure Supabase tables are ready

Run these once if your database does not already have them:

- [sql/create_scrape_jobs_table.sql](/Users/rusira/Desktop/Rocket/heyreach-scraper/sql/create_scrape_jobs_table.sql)
- [sql/add_linkedin_enrichment_columns.sql](/Users/rusira/Desktop/Rocket/heyreach-scraper/sql/add_linkedin_enrichment_columns.sql)
- [sql/create_do_not_funnel_tables.sql](/Users/rusira/Desktop/Rocket/heyreach-scraper/sql/create_do_not_funnel_tables.sql)

## 7. Start both app processes

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

Useful checks:

```bash
pm2 status
pm2 logs heyreach-web
pm2 logs heyreach-worker
curl http://127.0.0.1:3000
```

Persistent PM2 log files are also written under:

- `logs/heyreach-web.out.log`
- `logs/heyreach-web.err.log`
- `logs/heyreach-worker.out.log`
- `logs/heyreach-worker.err.log`

Per-job structured logs are written as newline-delimited JSON files under:

- `logs/jobs/<job-id>.ndjson`

## 8. Configure nginx

Copy the included config:

```bash
sudo cp deploy/nginx/heyreach-scraper.conf /etc/nginx/sites-available/heyreach-scraper.conf
sudo ln -s /etc/nginx/sites-available/heyreach-scraper.conf /etc/nginx/sites-enabled/heyreach-scraper.conf
sudo nginx -t
sudo systemctl reload nginx
```

## 9. Add HTTPS

After DNS is live:

```bash
sudo certbot --nginx -d heyreach-scraper.weareteamrocket.com
```

Then verify:

```bash
curl -I https://heyreach-scraper.weareteamrocket.com
```

## 10. Updating later

```bash
cd /var/www/heyreach-scraper
git fetch origin
git checkout main
git pull origin main
npm install
npm run build
pm2 restart heyreach-web
pm2 restart heyreach-worker
```

## Notes

- Keep `pm2` in `fork` mode, not cluster mode.
- Run only one `heyreach-worker` instance. It runs several jobs at once by itself; a second worker would not know which LinkedIn accounts the first one is using.
- Parallel jobs need [supabase/migrations/20270103000000_parallel_jobs.sql](supabase/migrations/20270103000000_parallel_jobs.sql). Run it once in Supabase, after the new worker is deployed. Until then only one product job and one follower job run at a time.
- If the worker crashes mid-job and the job stops updating for 15 minutes, it will be marked failed automatically so the queue can move again.
- Full per-job logs are saved to server log files before the completion webhook is sent.
- The Direct page (`/direct`) needs no worker and no database table. It starts its own process on the web server and keeps accounts, progress and leads in `output/salesnav-direct`. Back up that folder; set `SALESNAV_DATA_DIR` to keep it somewhere else. Restarting `heyreach-web` can end a running search; press Continue to go on.
- Back up or rotate the `logs/` directory at the server level if you want long-term retention.
