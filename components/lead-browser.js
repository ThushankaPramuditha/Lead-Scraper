"use client";

import { useEffect, useRef, useState } from "react";

const DEFAULT_FILTERS = { search: "", owner: "", contacted: "", minScore: "", sort: "score" };

function formatDay(value) {
  return new Date(value).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

function initials(name) {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

function countLabel(count) {
  return `${count.toLocaleString()} ${count === 1 ? "lead" : "leads"}`;
}

async function request(url, options) {
  const response = await fetch(url, options);

  if (response.status === 401) {
    window.location.href = "/login";
    throw new Error("Please log in again");
  }

  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || "Something went wrong");
  }

  return response;
}

async function fetchJson(url, options) {
  return (await request(url, options)).json();
}

function OwnerOptions({ team, current }) {
  const emails = current && !team.includes(current) ? [current, ...team] : team;
  return emails.map((email) => (
    <option key={email} value={email}>
      {email}
    </option>
  ));
}

export default function LeadBrowser({ commitInfo = null, userEmail }) {
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [team, setTeam] = useState([]);
  const [selected, setSelected] = useState(() => new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState({ text: "", tone: "neutral" });
  const requestRef = useRef(0);

  function showError(error) {
    setMessage({ text: error instanceof Error ? error.message : "Something went wrong", tone: "error" });
  }

  async function loadLeads() {
    const requestId = (requestRef.current += 1);
    setLoading(true);

    try {
      const params = new URLSearchParams({ ...filters, page: String(page) });
      const data = await fetchJson(`/api/leads?${params}`);

      // A slower answer to an earlier search must not replace this one.
      if (requestId === requestRef.current) {
        setResult(data);
        setPage(data.page);
      }
    } catch (error) {
      if (requestId === requestRef.current) {
        showError(error);
      }
    } finally {
      if (requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    const timer = setTimeout(loadLeads, 250);
    return () => clearTimeout(timer);
  }, [filters, page]);

  useEffect(() => {
    fetchJson("/api/team")
      .then((data) => setTeam(data.emails))
      .catch(showError);
  }, []);

  function changeFilter(event) {
    const { name, value } = event.target;
    setFilters((current) => ({ ...current, [name]: value }));
    setPage(1);
    setSelected(new Set());
    setMessage({ text: "", tone: "neutral" });
  }

  function changePage(next) {
    setPage(next);
    setSelected(new Set());
  }

  async function track(personKeys, change, done) {
    setSaving(true);

    try {
      await fetchJson("/api/leads", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ personKeys, ...change }),
      });
      setSelected(new Set());
      await loadLeads();
      setMessage({ text: done, tone: "success" });
    } catch (error) {
      showError(error);
    } finally {
      setSaving(false);
    }
  }

  async function handleExport() {
    setExporting(true);

    try {
      const response = await request(`/api/leads/export?${new URLSearchParams(filters)}`);
      const count = Number(response.headers.get("X-Lead-Count"));
      const name = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1];
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = name || "leads.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage({ text: `Downloaded ${countLabel(count)}`, tone: "success" });
    } catch (error) {
      showError(error);
    } finally {
      setExporting(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  const items = result?.items || [];
  const total = result?.totalCount || 0;
  const pages = Math.max(1, Math.ceil(total / (result?.pageSize || 1)));
  const pageKeys = [...new Set(items.map((lead) => lead.personKey))];
  const allSelected = pageKeys.length > 0 && pageKeys.every((key) => selected.has(key));
  const people = `${selected.size} ${selected.size === 1 ? "person" : "people"}`;
  const filtered = Object.keys(DEFAULT_FILTERS).some(
    (name) => name !== "sort" && filters[name] !== DEFAULT_FILTERS[name],
  );

  function toggle(personKey) {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(personKey)) {
        next.add(personKey);
      }
      return next;
    });
  }

  return (
    <main className="app-shell">
      <div className="dashboard">
        <header className="topbar">
          <div className="topbar__brand">
            <span aria-label="Heyreach X TeamRocket" className="brand-mark" role="img">
              <img alt="" className="brand-mark__rocket" src="/wtrxheyreach.png" />
              <img alt="" className="brand-mark__heyreach" src="/wtrxheyreach.png" />
            </span>
            <div className="topbar__copy">
              <p className="eyebrow">Lead List</p>
              <h1>Leads</h1>
            </div>
          </div>

          <div className="topbar__actions">
            <nav aria-label="Sections" className="section-nav">
              <a className="section-nav__tab" href="/">Product</a>
              <a className="section-nav__tab" href="/followers">Followers</a>
              <a className="section-nav__tab" href="/chunk">Chunk</a>
              <a className="section-nav__tab" href="/direct">Direct</a>
              <span aria-current="page" className="section-nav__tab is-active">Leads</span>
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

        <section className="surface leads-surface">
          <div className="lead-filters">
            <label className="field lead-filters__search">
              <span>Search</span>
              <input
                name="search"
                onChange={changeFilter}
                placeholder="Name, job title, company, product or location"
                type="search"
                value={filters.search}
              />
            </label>
            <label className="field">
              <span>Owner</span>
              <select name="owner" onChange={changeFilter} value={filters.owner}>
                <option value="">Anyone</option>
                <option value="none">No owner</option>
                {userEmail ? <option value={userEmail}>Me</option> : null}
                <OwnerOptions team={team.filter((email) => email !== userEmail)} />
              </select>
            </label>
            <label className="field">
              <span>Contacted</span>
              <select name="contacted" onChange={changeFilter} value={filters.contacted}>
                <option value="">All</option>
                <option value="no">Not contacted</option>
                <option value="yes">Contacted</option>
              </select>
            </label>
            <label className="field">
              <span>Score</span>
              <select name="minScore" onChange={changeFilter} value={filters.minScore}>
                <option value="">Any</option>
                <option value="0">0 or more</option>
                <option value="40">40 or more</option>
                <option value="60">60 or more</option>
                <option value="80">80 or more</option>
              </select>
            </label>
            <label className="field">
              <span>Sort by</span>
              <select name="sort" onChange={changeFilter} value={filters.sort}>
                <option value="score">Highest score</option>
                <option value="newest">Newest</option>
                <option value="name">Name</option>
              </select>
            </label>
          </div>

          <div className="lead-toolbar">
            {selected.size ? (
              <div className="lead-toolbar__actions">
                <strong>{people} selected</strong>
                <select
                  aria-label="Set the owner of the selected people"
                  disabled={saving}
                  onChange={(event) => {
                    const owner = event.target.value;
                    track(
                      [...selected],
                      { ownerEmail: owner === "none" ? null : owner },
                      owner === "none" ? `Removed the owner of ${people}` : `Assigned ${people} to ${owner}`,
                    );
                  }}
                  value=""
                >
                  <option disabled value="">
                    Assign to...
                  </option>
                  <option value="none">No owner</option>
                  <OwnerOptions team={team} />
                </select>
                <button
                  className="ui-button ui-button--secondary"
                  disabled={saving}
                  onClick={() => track([...selected], { contacted: true }, `Marked ${people} as contacted`)}
                  type="button"
                >
                  Mark contacted
                </button>
                <button
                  className="ui-button ui-button--secondary"
                  disabled={saving}
                  onClick={() =>
                    track([...selected], { contacted: false }, `Marked ${people} as not contacted`)
                  }
                  type="button"
                >
                  Mark not contacted
                </button>
              </div>
            ) : (
              <span className={`inline-message inline-message--${message.tone}`} role="status">
                {message.text}
              </span>
            )}
            <div className="lead-toolbar__actions">
              <span className="ghost-pill">{loading ? "Loading..." : countLabel(total)}</span>
              <button
                className="ui-button ui-button--secondary"
                disabled={!total || loading || exporting}
                onClick={handleExport}
                title="Download every lead that matches the filters, on all pages"
                type="button"
              >
                {exporting ? "Downloading..." : "Download CSV"}
              </button>
            </div>
          </div>

          {items.length ? (
            <div className="lead-table__scroll">
              <table className="lead-table lead-table--all">
                <thead>
                  <tr>
                    <th>
                      <input
                        aria-label="Select everyone on this page"
                        checked={allSelected}
                        onChange={() => setSelected(allSelected ? new Set() : new Set(pageKeys))}
                        type="checkbox"
                      />
                    </th>
                    <th>Lead</th>
                    <th>Role</th>
                    <th>Product</th>
                    <th>Score</th>
                    <th>Owner</th>
                    <th>Contacted</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((lead) => (
                    <tr className="lead-row" key={lead.key}>
                      <td>
                        <input
                          aria-label={`Select ${lead.fullName}`}
                          checked={selected.has(lead.personKey)}
                          onChange={() => toggle(lead.personKey)}
                          type="checkbox"
                        />
                      </td>
                      <td>
                        <div className="lead-cell">
                          {lead.imageUrl ? (
                            <img alt="" className="lead-avatar lead-avatar--image" src={lead.imageUrl} />
                          ) : (
                            <span className="lead-avatar">{initials(lead.fullName)}</span>
                          )}
                          <div className="lead-copy">
                            {lead.linkedinUrl ? (
                              <a href={lead.linkedinUrl} rel="noreferrer" target="_blank">
                                {lead.fullName}
                              </a>
                            ) : (
                              <strong>{lead.fullName}</strong>
                            )}
                            {lead.email ? <small>{lead.email}</small> : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        {lead.jobTitle || "-"}
                        <small>{[lead.companyName, lead.location].filter(Boolean).join(" · ")}</small>
                      </td>
                      <td>
                        {lead.productName || "-"}
                        <small>
                          {[
                            lead.kind === "follower" ? "Follower" : null,
                            lead.doNotFunnel ? "Do not funnel" : null,
                            lead.scrapedAt ? formatDay(lead.scrapedAt) : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </td>
                      <td className="lead-table__score">
                        {lead.leadScore === null ? "-" : lead.leadScore.toLocaleString()}
                      </td>
                      <td>
                        <select
                          aria-label={`Owner of ${lead.fullName}`}
                          disabled={saving}
                          onChange={(event) => {
                            const owner = event.target.value || null;
                            track(
                              [lead.personKey],
                              { ownerEmail: owner },
                              owner
                                ? `Assigned ${lead.fullName} to ${owner}`
                                : `Removed the owner of ${lead.fullName}`,
                            );
                          }}
                          value={lead.ownerEmail || ""}
                        >
                          <option value="">No owner</option>
                          <OwnerOptions current={lead.ownerEmail} team={team} />
                        </select>
                      </td>
                      <td>
                        <label className="lead-contacted">
                          <input
                            aria-label={`${lead.fullName} was contacted`}
                            checked={Boolean(lead.contactedAt)}
                            disabled={saving}
                            onChange={(event) =>
                              track(
                                [lead.personKey],
                                { contacted: event.target.checked },
                                `Marked ${lead.fullName} as ${event.target.checked ? "" : "not "}contacted`,
                              )
                            }
                            type="checkbox"
                          />
                          {lead.contactedAt ? (
                            <span title={lead.contactedBy ? `By ${lead.contactedBy}` : undefined}>
                              {formatDay(lead.contactedAt)}
                            </span>
                          ) : null}
                        </label>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              <strong>{loading ? "Loading leads" : filtered ? "No leads match" : "No leads yet"}</strong>
              <p>
                {loading
                  ? "Reading every saved lead."
                  : filtered
                    ? "Try fewer words or a wider filter."
                    : "Leads appear here once a job has saved them."}
              </p>
            </div>
          )}

          {pages > 1 ? (
            <div className="lead-pager">
              <button
                className="ui-button ui-button--secondary"
                disabled={page <= 1 || loading}
                onClick={() => changePage(page - 1)}
                type="button"
              >
                Previous
              </button>
              <span className="ghost-pill">
                Page {page} of {pages}
              </span>
              <button
                className="ui-button ui-button--secondary"
                disabled={page >= pages || loading}
                onClick={() => changePage(page + 1)}
                type="button"
              >
                Next
              </button>
            </div>
          ) : null}
        </section>
      </div>
    </main>
  );
}
