"use client";

import { useCallback, useEffect, useState } from "react";
import { MAX_DAILY_LIMIT, MIN_DAILY_LIMIT, PAGE_SIZE, SUGGESTED_DAILY_LIMIT } from "../lib/salesnav-limits.js";
import GoLoginProfilePicker from "./gologin-profile-picker";

const REFRESH_MS = 5000;
const STATES = {
  new: "Not started",
  starting: "Starting",
  running: "Running",
  finished: "Finished",
  paused: "Paused",
  stopped: "Stopped",
  failed: "Failed",
  interrupted: "Interrupted",
};

const number = (value) => Number(value || 0).toLocaleString();
const plural = (count, word, many = `${word}s`) => `${number(count)} ${count === 1 ? word : many}`;
const isActive = (search) => ["starting", "running"].includes(search.state);

function formatWhen(value) {
  return new Date(value).toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function callApi(url, { method = "GET", body } = {}) {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) {
    window.location.href = "/login";
    throw new Error("Please log in again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "Something went wrong. Please try again.");
  }
  return data;
}

function Message({ error, children }) {
  return (
    <span
      aria-live="polite"
      className={`inline-message${error ? " inline-message--error" : ""}`}
      role={error ? "alert" : undefined}
    >
      {error || children}
    </span>
  );
}

function AddAccount({ accounts, onAdded }) {
  const [profiles, setProfiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [profileId, setProfileId] = useState("");
  const [dailyLimit, setDailyLimit] = useState(String(SUGGESTED_DAILY_LIMIT));
  const [ownerAgreed, setOwnerAgreed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const existing = accounts.find((account) => account.id === profileId);

  useEffect(() => {
    let cancelled = false;
    callApi("/api/gologin-profiles")
      .then((data) => !cancelled && setProfiles(data.items || []))
      .catch((loadError) => !cancelled && setError(loadError.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, []);

  function chooseProfile(id) {
    setProfileId(id);
    // The agreement belongs to one person, so another profile needs its own.
    setOwnerAgreed(false);
    const account = accounts.find((item) => item.id === id);
    setDailyLimit(String(account?.dailyLimit || SUGGESTED_DAILY_LIMIT));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await callApi("/api/direct/accounts", {
        method: "POST",
        body: { profileId, dailyLimit: Number(dailyLimit), ownerAgreed },
      });
      chooseProfile("");
      await onAdded();
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="composer-form" onSubmit={handleSubmit}>
      <div className="field">
        <span>GoLogin profile</span>
        <GoLoginProfilePicker
          disabled={saving || loading || !profiles.length}
          hint="Logged in to LinkedIn, with Sales Navigator"
          onChange={chooseProfile}
          placeholder={loading ? "Loading profiles..." : "Select a GoLogin profile"}
          profiles={profiles}
          value={profileId}
        />
      </div>
      <label className="field">
        <span>Leads per day</span>
        <input
          disabled={saving}
          max={MAX_DAILY_LIMIT}
          min={MIN_DAILY_LIMIT}
          onChange={(event) => setDailyLimit(event.target.value)}
          required
          type="number"
          value={dailyLimit}
        />
        <small className="field__note">
          Start at {SUGGESTED_DAILY_LIMIT} and raise it slowly. The maximum is{" "}
          {number(MAX_DAILY_LIMIT)}; a higher number means a higher risk of a restriction.
        </small>
      </label>
      <label className={`routing-checkbox${ownerAgreed ? " is-checked" : ""}`}>
        <input
          checked={ownerAgreed}
          disabled={saving}
          onChange={(event) => setOwnerAgreed(event.target.checked)}
          type="checkbox"
        />
        <span aria-hidden="true" className="routing-checkbox__control">
          {ownerAgreed ? "✓" : ""}
        </span>
        <span className="routing-checkbox__copy">
          <strong>The account owner has agreed</strong>
          <small>They know it is used for scraping and that LinkedIn can restrict it.</small>
        </span>
      </label>
      <div className="composer-footer">
        <Message error={error} />
        <button
          className="ui-button ui-button--primary"
          disabled={saving || !profileId || !ownerAgreed}
          type="submit"
        >
          {saving ? "Saving…" : existing ? "Update account" : "Add account"}
        </button>
      </div>
    </form>
  );
}

function Accounts({ accounts, locked, onChanged }) {
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  async function remove(account) {
    if (
      !window.confirm(
        `Remove ${account.name}? If it started a part of a search, another account reads that part again from the beginning.`,
      )
    ) {
      return;
    }
    setBusyId(account.id);
    setError("");
    try {
      await callApi(`/api/direct/accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" });
      await onChanged();
    } catch (removeError) {
      setError(removeError.message);
    } finally {
      setBusyId("");
    }
  }

  return (
    <section className="surface">
      <div className="surface__header">
        <div>
          <h2>Accounts</h2>
          <p>Every search is divided between these accounts.</p>
        </div>
        <span className="ghost-pill">{plural(accounts.length, "account")}</span>
      </div>
      {accounts.length ? (
        <ul className="weekly-list">
          {accounts.map((account) => (
            <li key={account.id}>
              <div className="weekly-list__copy">
                <strong>{account.name}</strong>
                <span className={account.restUntil ? "weekly-list__failed" : undefined}>
                  {account.restUntil
                    ? `LinkedIn gave a warning. Rests until ${formatWhen(account.restUntil)}`
                    : `${number(account.left)} of ${number(account.dailyLimit)} leads left today`}
                </span>
              </div>
              <button
                aria-label={`Remove ${account.name}`}
                className="ui-button ui-button--secondary ui-button--danger"
                disabled={locked || busyId === account.id}
                onClick={() => remove(account)}
                title={locked ? "Stop the running search first" : undefined}
                type="button"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="direct-empty">No accounts yet. Add the first one below.</p>
      )}
      {error ? (
        <div className="direct-error">
          <Message error={error} />
        </div>
      ) : null}
      <details className="direct-add" open={!accounts.length || undefined}>
        <summary>Add an account or change its limit</summary>
        <AddAccount accounts={accounts} onAdded={onChanged} />
      </details>
    </section>
  );
}

function StartSearch({ hasAccounts, running, onStarted }) {
  const [name, setName] = useState("");
  const [searchUrl, setSearchUrl] = useState("");
  const [maxLeads, setMaxLeads] = useState("");
  const [parallel, setParallel] = useState("3");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    setStarting(true);
    setError("");
    try {
      await callApi("/api/direct/searches", {
        method: "POST",
        body: {
          name,
          searchUrl,
          maxLeads: maxLeads ? Number(maxLeads) : null,
          parallel: Number(parallel),
        },
      });
      setName("");
      setSearchUrl("");
      await onStarted();
    } catch (startError) {
      setError(startError.message);
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className="surface">
      <div className="surface__header">
        <div>
          <h2>New search</h2>
          <p>Big searches are split into parts and shared between your accounts.</p>
        </div>
      </div>
      <form className="composer-form" onSubmit={handleSubmit}>
        <label className="field">
          <span>Name</span>
          <input
            disabled={starting}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            placeholder="For example: AWS engineers"
            value={name}
          />
        </label>
        <label className="field">
          <span>Sales Navigator URL</span>
          <textarea
            disabled={starting}
            onChange={(event) => setSearchUrl(event.target.value)}
            placeholder="https://www.linkedin.com/sales/search/people?query=..."
            required
            rows={4}
            value={searchUrl}
          />
          <small className="field__note">
            A search you started before continues where it stopped.
          </small>
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Maximum leads</span>
            <input
              disabled={starting}
              min={PAGE_SIZE}
              onChange={(event) => setMaxLeads(event.target.value)}
              placeholder="No maximum"
              type="number"
              value={maxLeads}
            />
            <small className="field__note">For this run. Empty uses all daily limits.</small>
          </label>
          <label className="field">
            <span>Browsers at once</span>
            <input
              disabled={starting}
              max={50}
              min={1}
              onChange={(event) => setParallel(event.target.value)}
              required
              type="number"
              value={parallel}
            />
            <small className="field__note">Your GoLogin plan must allow this many.</small>
          </label>
        </div>
        <div className="composer-footer">
          <Message error={error}>
            {!hasAccounts
              ? "Add an account first."
              : running
                ? "One search runs at a time."
                : "Ready to start"}
          </Message>
          <button
            className="ui-button ui-button--primary"
            disabled={starting || running || !hasAccounts || !searchUrl.trim()}
            type="submit"
          >
            {starting ? "Starting…" : "Start search"}
          </button>
        </div>
      </form>
    </section>
  );
}

function describePlan(search) {
  const { plan } = search;
  if (!plan) {
    return isActive(search) ? "Opening LinkedIn and checking the size of the search…" : "Size not known yet";
  }
  return [
    `${number(plan.read)} of ${number(plan.results)} results read`,
    plan.parts > 1 ? `${plan.partsDone} of ${plan.parts} parts finished` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function describeTime({ plan, state }) {
  if (!plan || state === "finished") {
    return null;
  }
  const accounts = `${plan.accountsForOneDay === 1 ? "One unused account" : `About ${plan.accountsForOneDay} unused accounts`} at ${number(MAX_DAILY_LIMIT)} a day could finish it in one day.`;
  return plan.minimumDays
    ? `At least ${plural(plan.minimumDays, "day")} with your accounts.${plan.minimumDays > 1 ? ` ${accounts}` : ""}`
    : accounts;
}

function Search({ search, running, hasAccounts, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { plan } = search;
  const percent = plan?.results ? Math.floor((plan.read / plan.results) * 100) : 0;
  const active = isActive(search);
  const time = describeTime(search);

  async function act(action) {
    setBusy(true);
    setError("");
    try {
      await action();
      await onChanged();
    } catch (actionError) {
      setError(actionError.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="direct-search">
      <div className="direct-search__top">
        <div className="weekly-list__copy">
          <strong>{search.name}</strong>
          <span>
            {search.startedAt ? `Last started ${formatWhen(search.startedAt)} · ` : ""}
            <a href={search.searchUrl} rel="noreferrer" target="_blank">
              Open search
            </a>
          </span>
        </div>
        <span className={`direct-state direct-state--${search.state}`}>
          {search.stopping ? "Stopping" : STATES[search.state]}
        </span>
      </div>

      <div
        aria-label={`Progress of ${search.name}`}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="direct-bar"
        role="progressbar"
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      <div className="weekly-list__copy">
        <span>{describePlan(search)}</span>
        {!active && search.uniqueLeads !== null ? (
          <span>{plural(search.uniqueLeads, "unique lead")} saved</span>
        ) : null}
        {time ? <span>{time}</span> : null}
        {search.stopping ? <span>Finishing the current page first.</span> : null}
        {search.state === "interrupted" ? (
          <span className="weekly-list__failed">
            The run ended unexpectedly. Saved leads are kept; continue when you are ready.
          </span>
        ) : null}
        {search.message ? (
          <span className={search.state === "failed" ? "weekly-list__failed" : undefined}>
            {search.message}
          </span>
        ) : null}
      </div>

      {search.log.length ? (
        <details className="direct-log">
          <summary>Latest activity</summary>
          <pre>{search.log.join("\n")}</pre>
        </details>
      ) : null}

      <div className="direct-search__actions">
        {active ? (
          <button
            aria-label={`Stop ${search.name}`}
            className="ui-button ui-button--secondary ui-button--danger"
            disabled={busy || search.stopping}
            onClick={() => act(() => callApi(`/api/direct/searches/${search.key}/stop`, { method: "POST" }))}
            type="button"
          >
            Stop
          </button>
        ) : search.state !== "finished" ? (
          <button
            aria-label={`Continue ${search.name}`}
            className="ui-button ui-button--secondary"
            disabled={busy || running || !hasAccounts}
            onClick={() =>
              act(() => callApi("/api/direct/searches", { method: "POST", body: { key: search.key } }))
            }
            type="button"
          >
            Continue
          </button>
        ) : null}
        {plan?.read ? (
          <a
            aria-label={`Download leads of ${search.name}`}
            className="ui-button ui-button--secondary"
            href={`/api/direct/searches/${search.key}/download`}
          >
            Download CSV
          </a>
        ) : null}
        {error ? <Message error={error} /> : null}
      </div>
    </li>
  );
}

export default function DirectScraper({ commitInfo, userEmail }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      setData(await callApi("/api/direct"));
      setError("");
    } catch (loadError) {
      setError(loadError.message);
    }
  }, []);

  useEffect(() => {
    let timer;
    let cancelled = false;
    async function poll() {
      if (!document.hidden) {
        await refresh();
      }
      if (!cancelled) {
        timer = setTimeout(poll, REFRESH_MS);
      }
    }
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  const accounts = data?.accounts || [];
  const searches = data?.searches || [];
  const running = searches.some(isActive);

  return (
    <main className="app-shell app-shell--direct">
      <div className="dashboard">
        <header className="topbar">
          <div className="topbar__brand">
            <span aria-label="Heyreach X TeamRocket" className="brand-mark" role="img">
              <img alt="" className="brand-mark__rocket" src="/wtrxheyreach.png" />
              <img alt="" className="brand-mark__heyreach" src="/wtrxheyreach.png" />
            </span>
            <div className="topbar__copy">
              <p className="eyebrow">Without HeyReach</p>
              <h1>Direct Scraper</h1>
            </div>
          </div>

          <div className="topbar__actions">
            <nav aria-label="Sections" className="section-nav">
              <a className="section-nav__tab" href="/">Product</a>
              <a className="section-nav__tab" href="/followers">Followers</a>
              <a className="section-nav__tab" href="/chunk">Chunk</a>
              <span aria-current="page" className="section-nav__tab is-active">Direct</span>
              <a className="section-nav__tab" href="/leads">Leads</a>
            </nav>
            {commitInfo?.label ? (
              <span className="commit-pill" title={commitInfo.label}>
                {commitInfo.shortSha ? <strong>{commitInfo.shortSha}</strong> : null}
                {commitInfo.subject ? <span>{commitInfo.subject}</span> : null}
              </span>
            ) : null}
            <span className="ghost-pill">{userEmail}</span>
            <button className="ui-button ui-button--secondary" onClick={handleLogout} type="button">
              Log out
            </button>
          </div>
        </header>

        {error ? (
          <div className="direct-error">
            <Message error={error} />
          </div>
        ) : null}
        {data ? (
          <div className="direct-workspace">
            <div className="direct-column">
              <Accounts accounts={accounts} locked={running} onChanged={refresh} />
              <StartSearch hasAccounts={accounts.length > 0} onStarted={refresh} running={running} />
            </div>
            <section className="surface">
              <div className="surface__header">
                <div>
                  <h2>Searches</h2>
                  <p>Runs continue when you close this page.</p>
                </div>
                <span className="ghost-pill">{plural(searches.length, "search", "searches")}</span>
              </div>
              {searches.length ? (
                <ul className="weekly-list">
                  {searches.map((search) => (
                    <Search
                      hasAccounts={accounts.length > 0}
                      key={search.key}
                      onChanged={refresh}
                      running={running}
                      search={search}
                    />
                  ))}
                </ul>
              ) : (
                <p className="direct-empty">No searches yet. Start one and its progress shows here.</p>
              )}
            </section>
          </div>
        ) : error ? null : (
          <p className="direct-empty">Loading…</p>
        )}
      </div>
    </main>
  );
}
