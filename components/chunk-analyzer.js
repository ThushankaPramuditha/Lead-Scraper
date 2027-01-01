"use client";

import { useEffect, useMemo, useRef, useState } from "react";

const GOLOGIN_VISIBLE_LIMIT = 50;

function formatNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString() : "0";
}

function formatDimension(value) {
  return String(value || "filter")
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatLogicStep(step) {
  const action = step?.selection === "EXCLUDED" ? "Exclude" : "Include";
  const values = Array.isArray(step?.values) ? step.values.join(", ") : "selected values";
  return `${action} ${values} in ${formatDimension(step?.dimension)}`;
}

function chunkCopyText(chunk) {
  const logic = chunk.logic?.length
    ? chunk.logic.map((step, index) => `${index + 1}. ${formatLogicStep(step)}`).join("\n")
    : "Original search — no split needed";

  return `Chunk ${chunk.chunk} — ${formatNumber(chunk.total)} results\n${logic}\n${chunk.url}`;
}

async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

export default function ChunkAnalyzer({ commitInfo, userEmail }) {
  const [searchUrl, setSearchUrl] = useState("");
  const [goLoginProfiles, setGoLoginProfiles] = useState([]);
  const [goLoginChoice, setGoLoginChoice] = useState("");
  const [goLoginSearch, setGoLoginSearch] = useState("");
  const [goLoginMenuOpen, setGoLoginMenuOpen] = useState(false);
  const [loadingProfiles, setLoadingProfiles] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState("");
  const [manifest, setManifest] = useState(null);
  const [copiedKey, setCopiedKey] = useState("");
  const goLoginMenuRef = useRef(null);
  const copiedTimerRef = useRef(null);

  const selectedGoLoginProfile = useMemo(
    () => goLoginProfiles.find((profile) => profile.id === goLoginChoice) || null,
    [goLoginChoice, goLoginProfiles],
  );
  const filteredGoLoginProfiles = useMemo(() => {
    const query = goLoginSearch.trim().toLowerCase();

    if (!query) {
      return goLoginProfiles;
    }

    return goLoginProfiles.filter((profile) =>
      [profile.name, profile.notes, profile.osLabel]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [goLoginProfiles, goLoginSearch]);

  useEffect(() => {
    let cancelled = false;

    async function loadProfiles() {
      setLoadingProfiles(true);

      try {
        const response = await fetch("/api/gologin-profiles", { cache: "no-store" });
        const data = await response.json();

        if (response.status === 401) {
          window.location.href = "/login";
          return;
        }
        if (!response.ok) {
          throw new Error(data.error || "Failed to load GoLogin profiles");
        }
        if (!cancelled) {
          setGoLoginProfiles(data.items || []);
          setError("");
        }
      } catch (profileError) {
        if (!cancelled) {
          setError(
            profileError instanceof Error
              ? profileError.message
              : "Failed to load GoLogin profiles",
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingProfiles(false);
        }
      }
    }

    loadProfiles();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    function handlePointerDown(event) {
      if (goLoginMenuRef.current && !goLoginMenuRef.current.contains(event.target)) {
        setGoLoginMenuOpen(false);
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  async function handleAnalyze(event) {
    event.preventDefault();

    if (!searchUrl.trim()) {
      setError("Paste a Sales Navigator people-search URL first.");
      return;
    }
    if (!goLoginChoice) {
      setError("Select a GoLogin profile first.");
      return;
    }

    setAnalyzing(true);
    setError("");
    setManifest(null);

    try {
      const response = await fetch("/api/chunk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          searchUrl: searchUrl.trim(),
          goLoginProfileId: goLoginChoice,
          goLoginProfileName: selectedGoLoginProfile?.name || null,
        }),
      });
      const data = await response.json();

      if (response.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (!response.ok) {
        throw new Error(data.error || "Failed to analyze the Sales Navigator search");
      }

      setManifest(data);
    } catch (analysisError) {
      setError(
        analysisError instanceof Error
          ? analysisError.message
          : "Failed to analyze the Sales Navigator search",
      );
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleCopy(key, text) {
    try {
      await copyText(text);
      setCopiedKey(key);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => setCopiedKey(""), 1800);
    } catch {
      setError("Could not copy to the clipboard. Copy the URL manually instead.");
    }
  }

  const allChunksText = manifest?.chunks?.map(chunkCopyText).join("\n\n") || "";

  return (
    <main className="app-shell app-shell--chunk">
      <div className="dashboard">
        <header className="topbar">
          <div className="topbar__brand">
            <span aria-label="Heyreach X TeamRocket" className="brand-mark" role="img">
              <img alt="" className="brand-mark__rocket" src="/wtrxheyreach.png" />
              <img alt="" className="brand-mark__heyreach" src="/wtrxheyreach.png" />
            </span>
            <div className="topbar__copy">
              <p className="eyebrow">Chunk Planner</p>
              <h1>Sales Nav Chunk Analyzer</h1>
            </div>
          </div>

          <div className="topbar__actions">
            <nav aria-label="Sections" className="section-nav">
              <a className="section-nav__tab" href="/">Product</a>
              <a className="section-nav__tab" href="/followers">Followers</a>
              <span aria-current="page" className="section-nav__tab is-active">Chunk</span>
              <a className="section-nav__tab" href="/direct">Direct</a>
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

        <section className="chunk-workspace">
          <section className="surface surface--composer">
            <div className="surface__header">
              <div>
                <h2>Analyze Search</h2>
                <p>Generate verified chunks without starting a scrape or saving a job.</p>
              </div>
              <span className="hint-pill hint-pill--auto">Preview only</span>
            </div>

            <form className="composer-form" onSubmit={handleAnalyze}>
              <label className="field">
                <span>Sales Navigator URL</span>
                <textarea
                  disabled={analyzing}
                  onChange={(event) => setSearchUrl(event.target.value)}
                  placeholder="https://www.linkedin.com/sales/search/people?query=..."
                  required
                  rows={5}
                  value={searchUrl}
                />
                <small className="field__note">
                  Use a Sales Navigator people-search URL. Its current filters become the base for every chunk.
                </small>
              </label>

              <div className="field">
                <span className="field__label-row">
                  <span>GoLogin Profile</span>
                  {goLoginProfiles.length ? (
                    <span className="hint-pill hint-pill--auto">
                      {goLoginProfiles.length} profiles
                    </span>
                  ) : null}
                </span>
                <div className="sender-picker" ref={goLoginMenuRef}>
                  <button
                    aria-label="Select GoLogin profile"
                    aria-expanded={goLoginMenuOpen}
                    className={`sender-picker__trigger${goLoginMenuOpen ? " is-open" : ""}`}
                    disabled={analyzing || loadingProfiles || !goLoginProfiles.length}
                    onClick={() => setGoLoginMenuOpen((open) => !open)}
                    type="button"
                  >
                    <span className="sender-picker__value">
                      <span className="sender-avatar sender-avatar--gologin">
                        {selectedGoLoginProfile
                          ? String(selectedGoLoginProfile.name || "G")
                              .replace(/^\[[^\]]*\]\s*/, "")
                              .charAt(0)
                              .toUpperCase() || "G"
                          : "G"}
                      </span>
                      <span className="sender-picker__copy">
                        <strong>
                          {selectedGoLoginProfile?.name ||
                            (loadingProfiles ? "Loading profiles..." : "Select a GoLogin profile")}
                        </strong>
                        <small>
                          {selectedGoLoginProfile
                            ? [selectedGoLoginProfile.osLabel, selectedGoLoginProfile.notes]
                                .filter(Boolean)
                                .join(" · ") || "No notes"
                            : "Used to authenticate the Sales Navigator analysis"}
                        </small>
                      </span>
                    </span>
                    <span aria-hidden="true" className="sender-picker__chevron">
                      {goLoginMenuOpen ? "▲" : "▼"}
                    </span>
                  </button>

                  {goLoginMenuOpen ? (
                    <div className="sender-picker__menu sender-picker__menu--searchable">
                      <div className="sender-picker__search">
                        <input
                          autoFocus
                          onChange={(event) => setGoLoginSearch(event.target.value)}
                          placeholder="Search profiles..."
                          type="text"
                          value={goLoginSearch}
                        />
                      </div>
                      <div className="sender-picker__scroll">
                        {filteredGoLoginProfiles.slice(0, GOLOGIN_VISIBLE_LIMIT).map((profile) => (
                          <button
                            className={`sender-option${profile.id === goLoginChoice ? " is-selected" : ""}`}
                            key={profile.id}
                            onClick={() => {
                              setGoLoginChoice(profile.id);
                              setGoLoginMenuOpen(false);
                            }}
                            type="button"
                          >
                            <span className="sender-avatar sender-avatar--gologin">
                              {String(profile.name || "G")
                                .replace(/^\[[^\]]*\]\s*/, "")
                                .charAt(0)
                                .toUpperCase() || "G"}
                            </span>
                            <span className="sender-picker__copy">
                              <strong>{profile.name}</strong>
                              <small>
                                {[profile.osLabel, profile.notes].filter(Boolean).join(" · ") || "No notes"}
                              </small>
                            </span>
                          </button>
                        ))}
                        {!filteredGoLoginProfiles.length ? (
                          <div className="sender-option sender-option--empty">
                            <span className="sender-picker__copy">
                              <strong>No matching profiles</strong>
                              <small>Try a different search term.</small>
                            </span>
                          </div>
                        ) : null}
                      </div>
                      {filteredGoLoginProfiles.length > GOLOGIN_VISIBLE_LIMIT ? (
                        <div className="sender-picker__footnote">
                          Showing {GOLOGIN_VISIBLE_LIMIT} of {filteredGoLoginProfiles.length} matches.
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="chunk-explainer">
                <strong>No scraping happens here</strong>
                <p>
                  The analyzer opens the selected profile, reads live result counts and filter facets,
                  then returns complete-coverage URLs capped at the configured chunk limit.
                </p>
              </div>

              <div className="composer-footer">
                <span
                  aria-live="polite"
                  className={`inline-message${error ? " inline-message--error" : ""}`}
                  role={error ? "alert" : undefined}
                >
                  {error || (analyzing ? "Analyzing the live Sales Navigator search…" : "Ready to analyze")}
                </span>
                <button
                  className="ui-button ui-button--primary"
                  disabled={analyzing || loadingProfiles || !searchUrl.trim() || !goLoginChoice}
                  type="submit"
                >
                  {analyzing ? "Analyzing…" : "Analyze & generate chunks"}
                </button>
              </div>
            </form>
          </section>

          <section className="surface surface--chunk-results">
            <div className="surface__header">
              <div>
                <h2>Generated Chunks</h2>
                <p>Verified sizes, split logic, and copy-ready Sales Navigator URLs.</p>
              </div>
              {manifest?.chunks?.length ? (
                <button
                  className="ui-button ui-button--secondary"
                  onClick={() => handleCopy("all", allChunksText)}
                  type="button"
                >
                  {copiedKey === "all" ? "Copied all" : "Copy all"}
                </button>
              ) : null}
            </div>

            {manifest ? (
              <div className="chunk-results">
                <div className="chunk-summary" aria-label="Chunk analysis summary">
                  <div><span>Total results</span><strong>{formatNumber(manifest.rootTotal)}</strong></div>
                  <div><span>Chunks</span><strong>{formatNumber(manifest.actualChunks)}</strong></div>
                  <div><span>Chunk limit</span><strong>{formatNumber(manifest.chunkLimit)}</strong></div>
                  <div><span>Live probes</span><strong>{formatNumber(manifest.requestsMade)}</strong></div>
                </div>

                <div className="chunk-coverage">
                  <span className="status-badge status-badge--success">Complete coverage</span>
                  <span>
                    {formatNumber(manifest.sumOfChunkCounts)} combined results · {formatNumber(manifest.possibleCoverageGap)} gap
                    {manifest.possibleOverlap ? " · possible overlap" : " · no detected overlap"}
                  </span>
                </div>

                <div className="chunk-list">
                  {manifest.chunks.map((chunk) => (
                    <article className="chunk-card" key={chunk.chunk}>
                      <div className="chunk-card__header">
                        <div>
                          <span className="eyebrow">Chunk {chunk.chunk} of {manifest.actualChunks}</span>
                          <h3>{formatNumber(chunk.total)} results</h3>
                        </div>
                        <button
                          aria-label={`Copy chunk ${chunk.chunk} URL`}
                          className="ui-button ui-button--secondary"
                          onClick={() => handleCopy(`chunk-${chunk.chunk}`, chunk.url)}
                          type="button"
                        >
                          {copiedKey === `chunk-${chunk.chunk}` ? "Copied" : "Copy URL"}
                        </button>
                      </div>

                      <div className="chunk-card__logic">
                        <span>Split logic</span>
                        {chunk.logic?.length ? (
                          <ol>
                            {chunk.logic.map((step, index) => (
                              <li key={`${step.dimension}-${step.selection}-${index}`}>
                                <span className={`logic-operation logic-operation--${String(step.selection).toLowerCase()}`}>
                                  {step.selection === "EXCLUDED" ? "Exclude" : "Include"}
                                </span>
                                <span>{formatDimension(step.dimension)}</span>
                                <strong>{step.values?.join(", ")}</strong>
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <p>Original search — it already fits within the chunk limit.</p>
                        )}
                      </div>

                      <div className="chunk-card__url">
                        <code>{chunk.url}</code>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            ) : (
              <div className="chunk-empty">
                <span aria-hidden="true">01 / 02 / 03</span>
                <strong>Your chunk plan will appear here</strong>
                <p>Each result includes its verified size, filter logic, and a URL you can copy.</p>
              </div>
            )}
          </section>
        </section>
      </div>
    </main>
  );
}
