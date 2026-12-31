"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import GoLoginProfilePicker from "./gologin-profile-picker.js";
import WeeklySearches from "./weekly-searches.js";
import { LEAD_SCORE_MAX, LEAD_SCORE_MIN } from "../lib/lead-scoring.js";

const JOBS_PAGE_SIZE = 12;
const PRODUCT_COLOR_ORANGE = "orange";
const PRODUCT_COLOR_YELLOW = "yellow";
const MIN_CHUNK_COOLDOWN_MINUTES = 15;

function defaultJobsPagination() {
  return {
    page: 1,
    pageSize: JOBS_PAGE_SIZE,
    totalCount: 0,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  };
}

function buildJobsUrl(page = 1, pageSize = JOBS_PAGE_SIZE) {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  });

  return `/api/jobs?${params.toString()}`;
}

function exactProductMatch(products, query) {
  const target = query.trim().toLowerCase();
  return products.find(
    (product) => String(product.productName || "").trim().toLowerCase() === target,
  );
}

function formatPhase(phase) {
  return String(phase || "idle").replaceAll("-", " ");
}

function formatDate(value) {
  if (!value) {
    return "-";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "-";
  }

  return date.toLocaleString();
}

function isActiveJob(job) {
  return job?.status === "running";
}

function isQueuedJob(job) {
  return ["pending", "queued", "chunk_pending", "local_pending"].includes(job?.status);
}

function isStoppableJob(job) {
  return isActiveJob(job) || isQueuedJob(job);
}

function isRetryableJob(job) {
  return job?.status === "failed" || job?.status === "cancelled";
}

function formatDuration(startValue, endValue) {
  const start = new Date(startValue);
  const end = new Date(endValue);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return "0:00";
  }

  const totalSeconds = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function buildJobMetrics(job) {
  const enrichment = job?.stepCounts?.enrichment || {};
  const fetch = job?.stepCounts?.fetch || {};
  const save = job?.stepCounts?.save || {};
  const leadScoreSummary = save.leadScoreSummary || job?.stats?.leadScoreSummary || {};
  const total = Number(fetch.leadCount || enrichment.total || job?.stats?.currentLeadCount || 0);
  const completed = Number(enrichment.completed || 0);
  const saved = Number(save.insertedCount || 0);
  const succeeded = Number(enrichment.succeeded || 0);
  const failed = Number(enrichment.failed || 0);
  const skipped = Number(enrichment.skipped || 0);
  const alreadyHad = Number(enrichment.alreadyHad || 0);
  const reused = Number(enrichment.reused || 0);
  const scoreCount = Number(leadScoreSummary.count || 0);
  const scoreAverage =
    leadScoreSummary.average === null || leadScoreSummary.average === undefined
      ? null
      : Number(leadScoreSummary.average);
  const scoreMin =
    leadScoreSummary.min === null || leadScoreSummary.min === undefined
      ? null
      : Number(leadScoreSummary.min);
  const scoreMax =
    leadScoreSummary.max === null || leadScoreSummary.max === undefined
      ? null
      : Number(leadScoreSummary.max);
  const inEnrichment = Array.isArray(enrichment.currentBatchLeads)
    ? enrichment.currentBatchLeads.length
    : Math.max(0, total - completed);
  const percent = total > 0 ? Math.max(0, Math.min(100, (completed / total) * 100)) : 0;

  return {
    total,
    completed,
    saved,
    succeeded,
    failed,
    skipped,
    alreadyHad,
    reused,
    inEnrichment,
    percent,
    scoreCount,
    scoreAverage: Number.isFinite(scoreAverage) ? scoreAverage : null,
    scoreMin: Number.isFinite(scoreMin) ? scoreMin : null,
    scoreMax: Number.isFinite(scoreMax) ? scoreMax : null,
  };
}

function scoreRatio(value) {
  const safeValue = Number(value);

  if (!Number.isFinite(safeValue)) {
    return 0;
  }

  return Math.max(
    0,
    Math.min(1, (safeValue - LEAD_SCORE_MIN) / (LEAD_SCORE_MAX - LEAD_SCORE_MIN)),
  );
}

function scoreToneStyle(value) {
  const ratio = scoreRatio(value);
  const hue = Math.round(8 + ratio * 132);
  const saturation = Math.round(72 - ratio * 8);
  const lightness = Math.round(95 - ratio * 9);
  const textLightness = Math.round(32 - ratio * 8);
  const borderLightness = Math.round(84 - ratio * 10);

  return {
    "--score-hue": String(hue),
    "--score-saturation": `${saturation}%`,
    "--score-lightness": `${lightness}%`,
    "--score-text-lightness": `${textLightness}%`,
    "--score-border-lightness": `${borderLightness}%`,
  };
}

function formatScoreValue(value, { decimals = 0 } = {}) {
  const score = Number(value);

  if (!Number.isFinite(score)) {
    return "-";
  }

  return score.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function AnimatedNumber({ value, decimals = 0, duration = 700 }) {
  const [displayValue, setDisplayValue] = useState(() => {
    const initialValue = Number(value);
    return Number.isFinite(initialValue) ? initialValue : null;
  });
  const frameRef = useRef(0);
  const targetRef = useRef(null);

  useEffect(() => {
    const target = Number(value);

    if (!Number.isFinite(target)) {
      targetRef.current = null;
      setDisplayValue(null);
      return undefined;
    }

    if (targetRef.current === target) {
      return undefined;
    }

    targetRef.current = target;

    if (target <= 0) {
      setDisplayValue(target);
      return undefined;
    }

    const start = performance.now();

    function tick(now) {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - progress) * (1 - progress);
      setDisplayValue(target * eased);

      if (progress < 1) {
        frameRef.current = requestAnimationFrame(tick);
      } else {
        setDisplayValue(target);
      }
    }

    setDisplayValue(0);
    frameRef.current = requestAnimationFrame(tick);

    return () => {
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current);
      }
    };
  }, [duration, value]);

  return formatScoreValue(displayValue, { decimals });
}

function LeadScoreBadge({ value, decimals = 0, animate = true, pendingLabel = "-" }) {
  // Number(null) is 0, but a missing score is not a score of zero.
  const score = value === null || value === undefined ? NaN : Number(value);

  if (!Number.isFinite(score)) {
    return <span className="score-pill score-pill--empty">{pendingLabel}</span>;
  }

  return (
    <span className="score-pill" style={scoreToneStyle(score)}>
      {animate ? (
        <AnimatedNumber decimals={decimals} value={score} />
      ) : (
        formatScoreValue(score, { decimals })
      )}
    </span>
  );
}

const SEARCH_MATCH_LABELS = { match: "Matches", mismatch: "Check", unknown: "Not checked" };

function SearchMatchBadge({ match }) {
  if (!match) {
    return "-";
  }

  return (
    <span className={`match-badge match-badge--${match.status}`} title={match.reason || undefined}>
      {SEARCH_MATCH_LABELS[match.status]}
    </span>
  );
}

function LeadInsight({ insight, error }) {
  if (error || !insight) {
    return <p className="lead-insight__note">{error || "Loading..."}</p>;
  }

  const { score, unscored, match, uncheckedFilters } = insight;

  return (
    <div className="lead-insight">
      <section>
        <strong>{score ? `Score ${formatScoreValue(score.total)}` : "Score"}</strong>
        {score ? (
          <ul>
            {score.factors.map((factor) => (
              <li key={factor.label}>
                <span>
                  {factor.label}
                  {factor.note ? <em>: {factor.note}</em> : null}
                </span>
                <b>
                  {factor.max ? `${factor.points} / ${factor.max}` : formatScoreValue(factor.points)}
                </b>
              </li>
            ))}
          </ul>
        ) : (
          <p className="lead-insight__note">
            {unscored
              ? "Not scored, because the profile could not be loaded."
              : "This score was made with older rules, so it cannot be broken down."}
          </p>
        )}
      </section>
      <section>
        <strong>Search match: {SEARCH_MATCH_LABELS[match.status]}</strong>
        {match.checks.length ? (
          <ul>
            {match.checks.map((check) => (
              <li key={check.label}>
                <span>{check.note}</span>
                <b className={`match-badge match-badge--${check.result}`}>
                  {SEARCH_MATCH_LABELS[check.result]}
                </b>
              </li>
            ))}
          </ul>
        ) : (
          <p className="lead-insight__note">{match.reason}.</p>
        )}
        {uncheckedFilters.length ? (
          <p className="lead-insight__note">
            Filters not compared: {uncheckedFilters.join(", ")}.
          </p>
        ) : null}
      </section>
    </div>
  );
}

function buildOverview(jobs, { totalCount = jobs.length, activeJob = null } = {}) {
  return jobs.reduce(
    (totals, job) => {
      const metrics = buildJobMetrics(job);

      totals.completed += job?.status === "completed" ? 1 : 0;
      totals.leads += metrics.total;

      return totals;
    },
    {
      total: totalCount,
      running: activeJob ? 1 : 0,
      completed: 0,
      leads: 0,
    },
  );
}

function statusLabel(status) {
  if (status === "completed") {
    return "Done";
  }

  if (status === "cancelled") {
    return "Stopped";
  }

  if (status === "local_pending") {
    return "Queued (local)";
  }

  if (status === "pending" || status === "queued" || status === "chunk_pending") {
    return "Queued";
  }

  return status || "idle";
}

function leadStatusLabel(status) {
  if (status === "running") {
    return "Enriching";
  }

  if (status === "success") {
    return "Enriched";
  }

  if (status === "failed") {
    return "Enrichment Failed";
  }

  if (status === "skipped") {
    return "Skipped";
  }

  if (status === "queued") {
    return "Queued";
  }

  if (status === "already_had") {
    return "Already Had";
  }

  return status || "Pending";
}

function leadKey(lead) {
  return (
    lead.linkedinUrl ||
    `${lead.fullName || "Unknown"}::${lead.jobTitle || ""}::${lead.id || ""}`
  );
}

function leadInitials(lead) {
  const parts = String(lead?.fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  return parts.slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("") || "L";
}

function accountInitials(account) {
  const parts = String(account?.fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  return parts.slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("") || "S";
}

function normalizeJobsPagination(payload) {
  const fallback = defaultJobsPagination();

  if (!payload || typeof payload !== "object") {
    return fallback;
  }

  const page = Number(payload.page);
  const pageSize = Number(payload.pageSize);
  const totalCount = Number(payload.totalCount);
  const totalPages = Number(payload.totalPages);

  return {
    page: Number.isFinite(page) && page > 0 ? page : fallback.page,
    pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : fallback.pageSize,
    totalCount: Number.isFinite(totalCount) && totalCount >= 0 ? totalCount : fallback.totalCount,
    totalPages: Number.isFinite(totalPages) && totalPages > 0 ? totalPages : fallback.totalPages,
    hasNextPage: Boolean(payload.hasNextPage),
    hasPreviousPage: Boolean(payload.hasPreviousPage),
  };
}

function pickJobId(items, currentSelectedJobId, activeJobId) {
  if (items.some((job) => job.id === currentSelectedJobId)) {
    return currentSelectedJobId;
  }

  return items.find((job) => job.id === activeJobId)?.id || items[0]?.id || "";
}

function formatPageRange(pagination, count) {
  if (!count) {
    return "No executions";
  }

  const start = (pagination.page - 1) * pagination.pageSize + 1;
  const end = start + count - 1;
  return `${start}-${end} of ${pagination.totalCount}`;
}

function formatCount(value) {
  const count = Number(value);
  return Number.isFinite(count) ? count.toLocaleString() : "-";
}

function formatChunkLogic(logic) {
  if (!Array.isArray(logic) || !logic.length) {
    return "Original search filters";
  }

  return logic
    .map((step) => {
      const dimension = String(step?.dimension || "Filter").replaceAll("_", " ");
      const selection = step?.selection === "EXCLUDED" ? "exclude" : "include";
      const values = Array.isArray(step?.values) ? step.values.filter(Boolean).join(", ") : "";
      return `${dimension}: ${selection}${values ? ` ${values}` : ""}`;
    })
    .join(" · ");
}

function formatCooldownRemaining(readyAt, now) {
  const ready = new Date(readyAt).getTime();
  if (!Number.isFinite(ready)) return null;
  const seconds = Math.max(0, Math.ceil((ready - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function chunkRunStatus(job, chunkIndex, completedChunkIndexes) {
  if (completedChunkIndexes.has(chunkIndex)) return "completed";
  const activeChunkIndex = Number(
    job?.stepCounts?.settle?.chunkIndex ?? job?.stepCounts?.scrape?.chunkIndex,
  );
  if (job?.status === "running" && activeChunkIndex === chunkIndex) {
    return job?.phase === "chunk-cooldown" ? "cooldown" : "running";
  }
  if (["failed", "cancelled"].includes(job?.status) && activeChunkIndex === chunkIndex) {
    return "stopped";
  }
  return "pending";
}

export default function ScrapeWizard({ commitInfo, localTestMode = false, userEmail }) {
  const [accounts, setAccounts] = useState([]);
  const [products, setProducts] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [jobsPagination, setJobsPagination] = useState(defaultJobsPagination());
  const [activeJob, setActiveJob] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState("");
  const [jobLeads, setJobLeads] = useState({ items: [] });
  const [searchUrl, setSearchUrl] = useState("");
  const [senderChoice, setSenderChoice] = useState("random");
  const [doNotFunnel, setDoNotFunnel] = useState(false);
  const [chunkSalesNav, setChunkSalesNav] = useState(false);
  const [goLoginProfiles, setGoLoginProfiles] = useState([]);
  const [goLoginChoice, setGoLoginChoice] = useState("");
  const [goLoginError, setGoLoginError] = useState("");
  const [productColor, setProductColor] = useState(PRODUCT_COLOR_ORANGE);
  const [productSearch, setProductSearch] = useState("");
  const [productId, setProductId] = useState("");
  const [manualProductName, setManualProductName] = useState("");
  const [manualProductId, setManualProductId] = useState("");
  const [manualPeeranalystLink, setManualPeeranalystLink] = useState("");
  const [message, setMessage] = useState("Loading...");
  const [messageTone, setMessageTone] = useState("neutral");
  const [senderMenuOpen, setSenderMenuOpen] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [loadingJobLeads, setLoadingJobLeads] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [stoppingJobId, setStoppingJobId] = useState("");
  const [retryingJobId, setRetryingJobId] = useState("");
  const [weeklySearches, setWeeklySearches] = useState([]);
  const [busyWeeklyId, setBusyWeeklyId] = useState("");
  const [repeatWeekly, setRepeatWeekly] = useState(false);
  const [openLeadKey, setOpenLeadKey] = useState("");
  const [leadInsights, setLeadInsights] = useState({});
  const [onlyLeadsToCheck, setOnlyLeadsToCheck] = useState(false);
  const [downloadingKind, setDownloadingKind] = useState("");
  const [chunkPlanOpen, setChunkPlanOpen] = useState(false);
  const [chunkLinksCopied, setChunkLinksCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const senderMenuRef = useRef(null);
  const chunkPlanTriggerRef = useRef(null);
  const chunkPlanDialogRef = useRef(null);
  const chunkPlanCloseRef = useRef(null);

  useEffect(() => {
    loadInitialData().catch((error) => {
      setMessage(error instanceof Error ? error.message : "Failed to load data");
      setMessageTone("error");
      setLoadingInitial(false);
      setLoadingJobs(false);
    });
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      loadJobs({ silent: true, page: jobsPagination.page }).catch(() => {});
    }, 5000);

    return () => {
      clearInterval(timer);
    };
  }, [jobsPagination.page]);

  useEffect(() => {
    const load = () => loadWeeklySearches().catch(() => {});
    load();
    const timer = setInterval(load, 30000);

    return () => {
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (productColor === PRODUCT_COLOR_YELLOW) {
      setProductId(manualProductId.trim());
      return;
    }

    const product = exactProductMatch(products, productSearch);
    setProductId(product ? String(product.productId) : "");
  }, [manualProductId, productColor, productSearch, products]);

  useEffect(() => {
    if (senderChoice === "random") {
      return;
    }

    const hasSelectedSender = accounts.some(
      (account) => String(account.id) === String(senderChoice),
    );

    if (!hasSelectedSender) {
      setSenderChoice("random");
    }
  }, [accounts, senderChoice]);

  useEffect(() => {
    if (!senderMenuOpen) {
      return undefined;
    }

    function handlePointerDown(event) {
      if (!senderMenuRef.current?.contains(event.target)) {
        setSenderMenuOpen(false);
      }
    }

    function handleEscape(event) {
      if (event.key === "Escape") {
        setSenderMenuOpen(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleEscape);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [senderMenuOpen]);

  useEffect(() => {
    if (!jobs.length) {
      setSelectedJobId("");
      setJobLeads({ items: [] });
      return;
    }

    const hasSelectedJob = jobs.some((job) => job.id === selectedJobId);

    if (!hasSelectedJob) {
      setSelectedJobId(jobs[0]?.id || "");
    }
  }, [jobs, selectedJobId]);

  const selectedJob = useMemo(
    () => jobs.find((job) => job.id === selectedJobId) || null,
    [jobs, selectedJobId],
  );

  useEffect(() => {
    if (goLoginChoice && !goLoginProfiles.some((profile) => profile.id === goLoginChoice)) {
      setGoLoginChoice("");
    }
  }, [goLoginChoice, goLoginProfiles]);

  useEffect(() => {
    setChunkPlanOpen(false);
    setChunkLinksCopied(false);
  }, [selectedJobId]);

  useEffect(() => {
    if (!chunkPlanOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement;
    document.body.style.overflow = "hidden";
    chunkPlanCloseRef.current?.focus();

    function handleKeyDown(event) {
      if (event.key === "Escape") {
        setChunkPlanOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = chunkPlanDialogRef.current?.querySelectorAll(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
      else chunkPlanTriggerRef.current?.focus();
    };
  }, [chunkPlanOpen]);

  const selectedChunkPlan = selectedJob?.stepCounts?.chunking || null;
  const selectedChunks = Array.isArray(selectedChunkPlan?.chunks)
    ? selectedChunkPlan.chunks
    : [];
  const completedChunkLists = Array.isArray(selectedJob?.stepCounts?.settle?.lists)
    ? selectedJob.stepCounts.settle.lists
    : [];
  const completedChunkIndexes = new Set(
    completedChunkLists
      .map((item) => Number(item?.chunkIndex))
      .filter((value) => Number.isInteger(value)),
  );
  const chunkCooldown =
    selectedJob?.stepCounts?.scrape?.cooldown || selectedJob?.stats?.chunkCooldown || null;
  const chunkCooldownRemaining =
    chunkCooldown?.status === "running"
      ? formatCooldownRemaining(chunkCooldown.readyAt, now)
      : null;

  useEffect(() => {
    if (!selectedJobId) {
      return undefined;
    }

    loadJobLeads(selectedJobId).catch(() => {});

    if (!isActiveJob(selectedJob)) {
      return undefined;
    }

    const timer = setInterval(() => {
      loadJobLeads(selectedJobId, { silent: true }).catch(() => {});
    }, 5000);

    return () => {
      clearInterval(timer);
    };
    // Job objects are replaced on every refresh, so depend on what changes the leads.
  }, [selectedJobId, selectedJob?.status]);

  useEffect(() => {
    setOpenLeadKey("");
    setLeadInsights({});
    setOnlyLeadsToCheck(false);
  }, [selectedJobId, selectedJob?.status]);

  const overview = useMemo(
    () => buildOverview(jobs, { totalCount: jobsPagination.totalCount, activeJob }),
    [jobs, jobsPagination.totalCount, activeJob],
  );
  const selectedJobMetrics = useMemo(
    () => buildJobMetrics(selectedJob || {}),
    [selectedJob],
  );
  const canDownloadBasicLeads = Boolean(
    selectedJob?.listId && selectedJob?.stepCounts?.settle?.status === "completed",
  );
  const canDownloadEnrichedLeads = Boolean(
    selectedJob?.status === "completed" && selectedJobMetrics.saved,
  );
  const selectedSenderAccount = useMemo(
    () => accounts.find((account) => String(account.id) === String(senderChoice)) || null,
    [accounts, senderChoice],
  );
  const selectedGoLoginProfile = useMemo(
    () => goLoginProfiles.find((profile) => profile.id === goLoginChoice) || null,
    [goLoginChoice, goLoginProfiles],
  );
  const allLeads = useMemo(
    () => (Array.isArray(jobLeads.items) ? jobLeads.items : []),
    [jobLeads],
  );
  const leadsToCheck = useMemo(
    () => allLeads.filter((lead) => lead.searchMatch?.status === "mismatch"),
    [allLeads],
  );
  const displayedLeads = onlyLeadsToCheck ? leadsToCheck : allLeads;
  const executionRangeLabel = useMemo(
    () => formatPageRange(jobsPagination, jobs.length),
    [jobs, jobsPagination],
  );

  async function fetchJson(url, options = {}) {
    const response = await fetch(url, options);
    const data = await response.json();

    if (response.status === 401) {
      window.location.href = "/login";
      throw new Error("Unauthorized");
    }

    if (!response.ok) {
      const error = new Error(data.error || "Request failed");
      error.payload = data;
      error.status = response.status;
      throw error;
    }

    return data;
  }

  function updateMessage(nextMessage, nextTone = "neutral") {
    setMessage(nextMessage);
    setMessageTone(nextTone);
  }

  function applyJobsResponse(jobsResponse) {
    const nextJobs = Array.isArray(jobsResponse.items) ? jobsResponse.items : [];
    const nextPagination = normalizeJobsPagination(jobsResponse.pagination);

    setJobs(nextJobs);
    setJobsPagination(nextPagination);
    setActiveJob(jobsResponse.activeJob || null);

    return { nextJobs, nextPagination };
  }

  async function loadInitialData() {
    setLoadingJobs(true);

    const [accountsResponse, productsResponse, jobsResponse, goLoginResult] = await Promise.all([
      fetchJson("/api/accounts"),
      productColor === PRODUCT_COLOR_ORANGE
        ? fetchJson("/api/products")
        : Promise.resolve({ items: products }),
      fetchJson(buildJobsUrl(1, JOBS_PAGE_SIZE)),
      fetchJson("/api/gologin-profiles").then(
        (response) => ({ ok: true, response }),
        (error) => ({ ok: false, error }),
      ),
    ]);

    setAccounts(accountsResponse.items || []);
    setProducts(productsResponse.items || []);
    if (goLoginResult.ok) {
      setGoLoginProfiles(goLoginResult.response.items || []);
      setGoLoginError("");
    } else {
      setGoLoginProfiles([]);
      setGoLoginError(
        goLoginResult.error instanceof Error
          ? goLoginResult.error.message
          : "Failed to load GoLogin profiles",
      );
    }

    const { nextJobs } = applyJobsResponse(jobsResponse);
    setSelectedJobId((currentSelectedJobId) =>
      pickJobId(nextJobs, currentSelectedJobId, jobsResponse.activeJobId),
    );
    setLoadingInitial(false);
    setLoadingJobs(false);
    updateMessage("Ready", "success");
  }

  async function loadJobs({ silent = false, page = jobsPagination.page, autoSelectFirst = false } = {}) {
    setLoadingJobs(true);

    try {
      const jobsResponse = await fetchJson(buildJobsUrl(page, JOBS_PAGE_SIZE));
      const { nextJobs } = applyJobsResponse(jobsResponse);

      if (autoSelectFirst) {
        setSelectedJobId(nextJobs[0]?.id || "");
      }

      if (!silent) {
        updateMessage("Refreshed", "neutral");
      }
    } finally {
      setLoadingJobs(false);
    }
  }

  async function loadJobLeads(jobId, { silent = false } = {}) {
    if (!jobId) {
      setJobLeads({ items: [] });
      return;
    }

    if (!silent) {
      setLoadingJobLeads(true);
    }

    try {
      const response = await fetchJson(`/api/jobs/${jobId}/leads`);
      setJobLeads({
        items: response.items || [],
      });
    } finally {
      if (!silent) {
        setLoadingJobLeads(false);
      }
    }
  }

  async function loadWeeklySearches() {
    const response = await fetchJson("/api/weekly-searches");
    setWeeklySearches(response.items || []);
  }

  async function createWeeklySearch(jobId) {
    await fetchJson("/api/weekly-searches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }),
    });
    await loadWeeklySearches();
  }

  async function handleRepeatJob(jobId) {
    setBusyWeeklyId(jobId);

    try {
      await createWeeklySearch(jobId);
      updateMessage("This search now repeats every week", "success");
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to repeat this search", "error");
    } finally {
      setBusyWeeklyId("");
    }
  }

  async function handleWeeklyAction(search, action) {
    const name = search.productName || "this search";

    if (action === "delete" && !window.confirm(`Stop repeating ${name}? Saved leads are kept.`)) {
      return;
    }

    setBusyWeeklyId(search.id);

    try {
      await fetchJson(`/api/weekly-searches/${search.id}`, {
        method: action === "delete" ? "DELETE" : "PATCH",
        ...(action === "delete"
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action }),
            }),
      });
      await loadWeeklySearches();
      updateMessage(
        {
          pause: "Weekly search paused",
          resume: "Weekly search resumed",
          delete: "Weekly search removed",
          "run-now": "The worker will queue this search within about a minute",
        }[action],
        "success",
      );
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to change the search", "error");
    } finally {
      setBusyWeeklyId("");
    }
  }

  async function toggleLeadInsight(lead) {
    const key = leadKey(lead);

    if (openLeadKey === key) {
      setOpenLeadKey("");
      return;
    }

    setOpenLeadKey(key);

    if (leadInsights[key]?.insight) {
      return;
    }

    setLeadInsights((current) => ({ ...current, [key]: {} }));
    const params = new URLSearchParams({ id: String(lead.id), geography: lead.geography });
    let result;

    try {
      const response = await fetchJson(`/api/jobs/${selectedJobId}/leads/insight?${params}`);
      result = { insight: response.insight };
    } catch (error) {
      result = { error: error instanceof Error ? error.message : "Failed to load the lead" };
    }

    setLeadInsights((current) => ({ ...current, [key]: result }));
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", {
      method: "POST",
    });
    window.location.href = "/login";
  }

  async function handleSubmit(event) {
    event.preventDefault();

    const isYellowProduct = productColor === PRODUCT_COLOR_YELLOW;
    const nextProductId = isYellowProduct ? manualProductId.trim() : productId.trim();
    const nextProductName = isYellowProduct ? manualProductName.trim() : "";
    const nextPeeranalystLink = isYellowProduct ? manualPeeranalystLink.trim() : "";

    if (!searchUrl.trim() || !nextProductId) {
      updateMessage("Search URL and a valid product are required.", "error");
      return;
    }

    if (isYellowProduct && (!nextProductName || !nextPeeranalystLink)) {
      updateMessage("Product name, product ID, and PeerAnalyst link are required.", "error");
      return;
    }

    if (chunkSalesNav && !goLoginChoice) {
      updateMessage("Select a GoLogin profile to inspect and chunk this search.", "error");
      return;
    }

    setSubmitting(true);
    updateMessage("Creating job...", "neutral");

    try {
      const created = await fetchJson("/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          searchUrl: searchUrl.trim(),
          productColor,
          productId: nextProductId,
          productName: nextProductName,
          peeranalystLink: nextPeeranalystLink,
          senderChoice,
          doNotFunnel,
          chunkSalesNav,
          goLoginProfileId: chunkSalesNav ? goLoginChoice : null,
          goLoginProfileName: chunkSalesNav ? selectedGoLoginProfile?.name || null : null,
        }),
      });

      await loadJobs({ silent: true, page: 1, autoSelectFirst: true });

      if (repeatWeekly) {
        try {
          await createWeeklySearch(created.job.id);
          setRepeatWeekly(false);
        } catch (error) {
          updateMessage(
            `Job created, but it will not repeat: ${error instanceof Error ? error.message : "unknown error"}`,
            "error",
          );
          return;
        }
      }

      updateMessage(repeatWeekly ? "Job created. It repeats every week" : "Job created", "success");
    } catch (error) {
      if (error?.status === 409 && error?.payload?.activeJob) {
        await loadJobs({ silent: true, page: jobsPagination.page });
        updateMessage("A job is already running.", "error");
      } else {
        updateMessage(error instanceof Error ? error.message : "Failed to create job", "error");
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStopJob(jobId) {
    if (!jobId) {
      return;
    }

    setStoppingJobId(jobId);
    updateMessage("Stopping job...", "neutral");

    try {
      await fetchJson(`/api/jobs/${jobId}`, {
        method: "DELETE",
      });

      await loadJobs({ silent: true, page: jobsPagination.page });
      updateMessage("Job stopped", "success");
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to stop job", "error");
    } finally {
      setStoppingJobId("");
    }
  }

  async function handleRetryJob(jobId, { failedEnrichmentsOnly = false } = {}) {
    setRetryingJobId(jobId);
    updateMessage("Re-queueing job...", "neutral");

    try {
      await fetchJson(`/api/jobs/${jobId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ failedEnrichmentsOnly }),
      });
      await loadJobs({ silent: true, page: jobsPagination.page });
      updateMessage(
        failedEnrichmentsOnly
          ? "Failed enrichments queued to run again"
          : "Job re-queued. Finished work is kept.",
        "success",
      );
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to retry job", "error");
    } finally {
      setRetryingJobId("");
    }
  }

  async function handleDownload(jobId, kind) {
    if (!jobId || !kind) {
      return;
    }

    setDownloadingKind(kind);
    updateMessage(`Preparing ${kind} lead download...`, "neutral");

    try {
      const response = await fetch(`/api/jobs/${jobId}/download?kind=${encodeURIComponent(kind)}`);

      if (response.status === 401) {
        window.location.href = "/login";
        throw new Error("Unauthorized");
      }

      if (!response.ok) {
        let errorMessage = "Failed to download leads";

        try {
          const payload = await response.json();
          errorMessage = payload.error || errorMessage;
        } catch {}

        throw new Error(errorMessage);
      }

      const blob = await response.blob();
      const contentDisposition = response.headers.get("content-disposition") || "";
      const filenameMatch = contentDisposition.match(/filename="([^"]+)"/i);
      const filename = filenameMatch?.[1] || `${kind}-leads.csv`;
      const objectUrl = window.URL.createObjectURL(blob);
      const anchor = document.createElement("a");

      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(objectUrl);

      updateMessage(`${kind === "basic" ? "Basic" : "Enriched"} leads download ready`, "success");
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to download leads", "error");
    } finally {
      setDownloadingKind("");
    }
  }

  async function handlePageChange(nextPage) {
    if (
      nextPage === jobsPagination.page ||
      nextPage < 1 ||
      nextPage > jobsPagination.totalPages ||
      loadingJobs
    ) {
      return;
    }

    updateMessage(`Loading executions from page ${nextPage}...`, "neutral");

    try {
      await loadJobs({ silent: true, page: nextPage, autoSelectFirst: true });
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to load executions", "error");
    }
  }

  async function handleCopyChunkLinks() {
    const links = selectedChunks.map((chunk) => chunk?.url).filter(Boolean);
    if (!links.length) return;

    try {
      await navigator.clipboard.writeText(links.join("\n"));
      setChunkLinksCopied(true);
      window.setTimeout(() => setChunkLinksCopied(false), 2500);
    } catch {
      setChunkLinksCopied(false);
    }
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
              <p className="eyebrow">Scrape Queue</p>
              <h1>Sales Nav Scraper</h1>
            </div>
          </div>

          <div className="topbar__actions">
            <nav aria-label="Sections" className="section-nav">
              <span aria-current="page" className="section-nav__tab is-active">
                Product
              </span>
              <a className="section-nav__tab" href="/followers">
                Followers
              </a>
              <a className="section-nav__tab" href="/chunk">
                Chunk
              </a>
              <a className="section-nav__tab" href="/leads">
                Leads
              </a>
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

        <section className="workspace-grid">
          <section className="surface surface--composer">
            <div className="surface__header">
              <div>
                <h2>New Job</h2>
                <p>
                  {localTestMode
                    ? "Local test mode: jobs run on this PC while \"npm run worker:local\" is open."
                    : "Queue jobs for the self-hosted worker."}
                </p>
              </div>
              <button
                className="ui-button ui-button--secondary"
                onClick={() => {
                  setLoadingInitial(true);
                  loadInitialData().catch((error) => {
                    updateMessage(
                      error instanceof Error ? error.message : "Failed to refresh data",
                      "error",
                    );
                    setLoadingInitial(false);
                    setLoadingJobs(false);
                  });
                }}
                type="button"
              >
                Refresh
              </button>
            </div>

            <form className="composer-form" onSubmit={handleSubmit}>
              <label className="field">
                <span>Sales Nav URL</span>
                <textarea
                  name="searchUrl"
                  onChange={(event) => setSearchUrl(event.target.value)}
                  placeholder="https://www.linkedin.com/sales/search/people?query=..."
                  rows={7}
                  value={searchUrl}
                  required
                />
              </label>

              <label className={`routing-checkbox chunking-option${chunkSalesNav ? " is-checked" : ""}`}>
                <input
                  checked={chunkSalesNav}
                  name="chunkSalesNav"
                  onChange={(event) => setChunkSalesNav(event.target.checked)}
                  type="checkbox"
                />
                <span className="routing-checkbox__control" aria-hidden="true">
                  {chunkSalesNav ? "✓" : ""}
                </span>
                <span className="routing-checkbox__copy">
                  <strong>This search is 2.5K+, chunk and scrape</strong>
                  <small>
                    Divide the search into verified links, run them sequentially, wait at least
                    15 minutes between chunks, then merge and deduplicate the leads.
                  </small>
                </span>
              </label>

              {chunkSalesNav ? (
                <div className="chunking-config">
                  <div className="field">
                    <span className="field__label-row">
                      <span>GoLogin profile for chunk planning</span>
                      {goLoginProfiles.length ? (
                        <span className="hint-pill hint-pill--auto">
                          {goLoginProfiles.length} profiles
                        </span>
                      ) : null}
                    </span>
                    <GoLoginProfilePicker
                      disabled={Boolean(goLoginError) || !goLoginProfiles.length}
                      hint="Search by name, ID or notes"
                      onChange={setGoLoginChoice}
                      placeholder={
                        goLoginError
                          ? "GoLogin unavailable"
                          : loadingInitial
                            ? "Loading profiles..."
                            : "Select a logged-in profile"
                      }
                      profiles={goLoginProfiles}
                      value={goLoginChoice}
                    />
                    <small className="field__note">
                      {goLoginError
                        ? goLoginError
                        : "Used only to inspect the search and create the verified link set. The selected HeyReach sender performs each scrape."}
                    </small>
                  </div>
                  <div className="chunking-config__notice" role="note">
                    <strong>Long-running mode</strong>
                    <span>
                      Nothing runs in parallel. Chunk 2 and later—and every retry—wait a minimum
                      of 15 minutes before starting.
                    </span>
                  </div>
                </div>
              ) : null}

              <fieldset className="product-color-fieldset">
                <legend>Product color</legend>
                <div aria-label="Product color" className="segmented-control" role="radiogroup">
                  <button
                    aria-checked={productColor === PRODUCT_COLOR_ORANGE}
                    className={`segmented-control__option segmented-control__option--orange${
                      productColor === PRODUCT_COLOR_ORANGE ? " is-selected" : ""
                    }`}
                    onClick={() => setProductColor(PRODUCT_COLOR_ORANGE)}
                    role="radio"
                    type="button"
                  >
                    <span aria-hidden="true" className="segmented-control__swatch" />
                    <span>Orange</span>
                  </button>
                  <button
                    aria-checked={productColor === PRODUCT_COLOR_YELLOW}
                    className={`segmented-control__option segmented-control__option--yellow${
                      productColor === PRODUCT_COLOR_YELLOW ? " is-selected" : ""
                    }`}
                    onClick={() => setProductColor(PRODUCT_COLOR_YELLOW)}
                    role="radio"
                    type="button"
                  >
                    <span aria-hidden="true" className="segmented-control__swatch" />
                    <span>Yellow</span>
                  </button>
                </div>
              </fieldset>

              {productColor === PRODUCT_COLOR_ORANGE ? (
                <div className="form-grid form-grid--single">
                  <label className="field">
                    <span>Product name</span>
                    <input
                      list="products-list"
                      name="productSearch"
                      onChange={(event) => setProductSearch(event.target.value)}
                      placeholder="Search products..."
                      type="text"
                      value={productSearch}
                      required
                    />
                    <datalist id="products-list">
                      {products.map((product) => (
                        <option key={String(product.productId)} value={product.productName || ""} />
                      ))}
                    </datalist>
                  </label>
                </div>
              ) : (
                <div className="form-grid form-grid--manual-product">
                  <label className="field">
                    <span>Product name</span>
                    <input
                      name="productName"
                      onChange={(event) => setManualProductName(event.target.value)}
                      placeholder="Enter product name"
                      type="text"
                      value={manualProductName}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Product ID</span>
                    <input
                      name="productId"
                      onChange={(event) => setManualProductId(event.target.value)}
                      placeholder="Enter product ID"
                      type="text"
                      value={manualProductId}
                      required
                    />
                  </label>
                  <label className="field field--full">
                    <span>PeerAnalyst link</span>
                    <input
                      name="peeranalystLink"
                      onChange={(event) => setManualPeeranalystLink(event.target.value)}
                      placeholder="https://..."
                      type="url"
                      value={manualPeeranalystLink}
                      required
                    />
                  </label>
                </div>
              )}

              <div className="field">
                <span>Sender</span>
                <div className="sender-picker" ref={senderMenuRef}>
                  <button
                    aria-expanded={senderMenuOpen}
                    className={`sender-picker__trigger${senderMenuOpen ? " is-open" : ""}`}
                    onClick={() => setSenderMenuOpen((open) => !open)}
                    type="button"
                  >
                    <span className="sender-picker__value">
                      {selectedSenderAccount ? (
                        <>
                          {selectedSenderAccount.avatarUrl ? (
                            <img
                              alt={`${selectedSenderAccount.fullName || "Sender"} avatar`}
                              className="sender-avatar sender-avatar--image"
                              src={selectedSenderAccount.avatarUrl}
                            />
                          ) : (
                            <span className="sender-avatar">
                              {accountInitials(selectedSenderAccount)}
                            </span>
                          )}
                          <span className="sender-picker__copy">
                            <strong>{selectedSenderAccount.fullName || "Unknown sender"}</strong>
                            <small>
                              {selectedSenderAccount.emailAddress || "No email"}
                            </small>
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="sender-avatar">R</span>
                          <span className="sender-picker__copy">
                            <strong>Random valid sender</strong>
                            <small>
                              {accounts.length
                                ? `${accounts.length} eligible profiles`
                                : "No eligible profiles"}
                            </small>
                          </span>
                        </>
                      )}
                    </span>
                    <span aria-hidden="true" className="sender-picker__chevron">
                      {senderMenuOpen ? "▲" : "▼"}
                    </span>
                  </button>

                  {senderMenuOpen ? (
                    <div className="sender-picker__menu">
                      <button
                        className={`sender-option${senderChoice === "random" ? " is-selected" : ""}`}
                        onClick={() => {
                          setSenderChoice("random");
                          setSenderMenuOpen(false);
                        }}
                        type="button"
                      >
                        <span className="sender-avatar">R</span>
                        <span className="sender-picker__copy">
                          <strong>Random valid sender</strong>
                          <small>
                            {accounts.length
                              ? `${accounts.length} eligible profiles`
                              : "No eligible profiles"}
                          </small>
                        </span>
                      </button>

                      {accounts.map((account) => (
                        <button
                          className={`sender-option${
                            String(account.id) === String(senderChoice) ? " is-selected" : ""
                          }`}
                          key={String(account.id)}
                          onClick={() => {
                            setSenderChoice(String(account.id));
                            setSenderMenuOpen(false);
                          }}
                          type="button"
                        >
                          {account.avatarUrl ? (
                            <img
                              alt={`${account.fullName || "Sender"} avatar`}
                              className="sender-avatar sender-avatar--image"
                              src={account.avatarUrl}
                            />
                          ) : (
                            <span className="sender-avatar">{accountInitials(account)}</span>
                          )}
                          <span className="sender-picker__copy">
                            <strong>{account.fullName || "Unknown sender"}</strong>
                            <small>{account.emailAddress || account.username || "No email"}</small>
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              <label className={`routing-checkbox${doNotFunnel ? " is-checked" : ""}`}>
                <input
                  checked={doNotFunnel}
                  name="doNotFunnel"
                  onChange={(event) => setDoNotFunnel(event.target.checked)}
                  type="checkbox"
                />
                <span className="routing-checkbox__control" aria-hidden="true">
                  {doNotFunnel ? "✓" : ""}
                </span>
                <span className="routing-checkbox__copy">
                  <strong>DO NOT FUNNEL</strong>
                  <small>Save this scrape to the isolated do-not-funnel lead tables.</small>
                </span>
              </label>

              <label className={`routing-checkbox routing-checkbox--weekly${repeatWeekly ? " is-checked" : ""}`}>
                <input
                  checked={repeatWeekly}
                  name="repeatWeekly"
                  onChange={(event) => setRepeatWeekly(event.target.checked)}
                  type="checkbox"
                />
                <span className="routing-checkbox__control" aria-hidden="true">
                  {repeatWeekly ? "✓" : ""}
                </span>
                <span className="routing-checkbox__copy">
                  <strong>REPEAT EVERY WEEK</strong>
                  <small>Run this search again each week and save only new people.</small>
                </span>
              </label>

              <div className="composer-footer">
                <div className={`inline-message inline-message--${messageTone}`}>
                  {loadingInitial ? "Loading..." : message}
                </div>
                <button
                  className="ui-button ui-button--primary"
                  disabled={loadingInitial || submitting}
                  type="submit"
                >
                  {submitting ? "Queueing..." : "Queue Job"}
                </button>
              </div>
            </form>
          </section>

          <aside className="workspace-side">
            <section className="surface surface--summary">
              <div className="surface__header">
                <div>
                  <h2>Overview</h2>
                  <p>Live worker and execution state.</p>
                </div>
              </div>

              <div className="stat-grid">
                <div className="stat-card">
                  <span>Tracked</span>
                  <strong>{overview.total}</strong>
                </div>
                <div className="stat-card">
                  <span>Running</span>
                  <strong>{overview.running}</strong>
                </div>
                <div className="stat-card">
                  <span>Shown Done</span>
                  <strong>{overview.completed}</strong>
                </div>
                <div className="stat-card">
                  <span>Shown Leads</span>
                  <strong>{overview.leads}</strong>
                </div>
              </div>

              <div className="active-panel">
                <div className="active-panel__top">
                  <span className="active-panel__label">Active Job</span>
                  <div className="active-panel__actions">
                    <span className={`status-badge status-badge--${activeJob?.status || "idle"}`}>
                      {statusLabel(activeJob?.status || "idle")}
                    </span>
                    {activeJob ? (
                      <button
                        className="ui-button ui-button--secondary ui-button--danger"
                        disabled={stoppingJobId === activeJob.id}
                        onClick={() => handleStopJob(activeJob.id)}
                        type="button"
                      >
                        {stoppingJobId === activeJob.id ? "Stopping..." : "Stop"}
                      </button>
                    ) : null}
                  </div>
                </div>
                <strong>{activeJob?.productName || "Nothing running"}</strong>
                <p>
                  {activeJob
                    ? `${formatPhase(activeJob.phase)} · ${formatDuration(activeJob.createdAt, now)}`
                    : "Queue a job to begin."}
                </p>
                {activeJob?.listId ? (
                  <span className="detail-text">Heyreach list ID: {activeJob.listId}</span>
                ) : null}
              </div>
            </section>
          </aside>
        </section>

        <WeeklySearches
          busyId={busyWeeklyId}
          items={weeklySearches}
          onAction={handleWeeklyAction}
        />

        <section className="surface surface--jobs">
          <div className="surface__header">
            <div>
              <h2>Job Tracker</h2>
              <p>Browse recent and older executions, then inspect one in detail.</p>
            </div>
            <span className="ghost-pill">
              {loadingJobs ? "Refreshing history..." : `${jobsPagination.totalCount} total`}
            </span>
          </div>

          {jobs.length ? (
            <div className="job-browser">
              <aside className="job-browser__rail">
                <div className="job-browser__toolbar">
                  <div className="job-browser__summary">
                    <strong>Execution History</strong>
                    <p>{executionRangeLabel}</p>
                  </div>

                  <div className="job-browser__pager">
                    <button
                      className="ui-button ui-button--secondary"
                      disabled={!jobsPagination.hasPreviousPage || loadingJobs}
                      onClick={() => handlePageChange(jobsPagination.page - 1)}
                      type="button"
                    >
                      Newer
                    </button>
                    <span className="ghost-pill">
                      Page {jobsPagination.page} of {jobsPagination.totalPages}
                    </span>
                    <button
                      className="ui-button ui-button--secondary"
                      disabled={!jobsPagination.hasNextPage || loadingJobs}
                      onClick={() => handlePageChange(jobsPagination.page + 1)}
                      type="button"
                    >
                      Older
                    </button>
                  </div>
                </div>

                <div className="job-list" role="list">
                  {jobs.map((job) => {
                    const isSelected = job.id === selectedJobId;
                    const metrics = buildJobMetrics(job);

                    return (
                      <button
                        className={`job-list-item${isSelected ? " is-selected" : ""}`}
                        key={job.id}
                        onClick={() => setSelectedJobId(job.id)}
                        type="button"
                      >
                        <div className="job-list-item__top">
                          <strong>{job.productName || "Untitled Job"}</strong>
                          <span className={`status-badge status-badge--${job.status}`}>
                            {statusLabel(job.status)}
                          </span>
                        </div>

                        <p>
                          {job.createdByEmail || "Unknown owner"}
                          {job.doNotFunnel ? " · DO NOT FUNNEL" : ""}
                          {job.chunkSalesNav ? " · CHUNKED" : ""}
                          {job.weeklySearchId ? " · WEEKLY" : ""}
                        </p>

                        <div className="job-list-item__meta">
                          <span>{formatDate(job.createdAt)}</span>
                          <span>{formatPhase(job.phase)}</span>
                        </div>

                        <div className="job-list-item__footer">
                          <span>{metrics.saved} saved</span>
                          <span>
                            {metrics.scoreCount
                              ? `Avg ${formatScoreValue(metrics.scoreAverage, { decimals: 1 })}`
                              : job.listId
                                ? `List ${job.listId}`
                                : `${metrics.total} leads`}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </aside>

              <div className="job-browser__detail">
                {selectedJob ? (
                  <div className="job-detail">
                    <div className="job-card__header">
                      <div className="job-card__copy">
                        <div className="job-card__title-row">
                          <h3>{selectedJob.productName || "Untitled Job"}</h3>
                          <span className="time-pill">
                            {formatDuration(
                              selectedJob.createdAt,
                              isActiveJob(selectedJob)
                                ? now
                                : selectedJob.updatedAt || selectedJob.createdAt,
                            )}
                          </span>
                        </div>
                        <p>
                          {selectedJob.createdByEmail || "Unknown owner"} ·{" "}
                          {formatDate(selectedJob.createdAt)}
                        </p>
                        {selectedJob.listId ? (
                          <span className="detail-text">Heyreach list ID: {selectedJob.listId}</span>
                        ) : null}
                      </div>

                      <div className="job-card__meta">
                        <span className={`status-badge status-badge--${selectedJob.status}`}>
                          {statusLabel(selectedJob.status)}
                        </span>
                        <span className="ghost-pill">{formatPhase(selectedJob.phase)}</span>
                        {isStoppableJob(selectedJob) ? (
                          <button
                            className="ui-button ui-button--secondary ui-button--danger"
                            disabled={stoppingJobId === selectedJob.id}
                            onClick={() => handleStopJob(selectedJob.id)}
                            type="button"
                          >
                            {stoppingJobId === selectedJob.id ? "Stopping..." : "Stop"}
                          </button>
                        ) : null}
                        {selectedJob.status === "completed" && !selectedJob.weeklySearchId ? (
                          <button
                            className="ui-button ui-button--secondary"
                            disabled={busyWeeklyId === selectedJob.id}
                            onClick={() => handleRepeatJob(selectedJob.id)}
                            title="Run this search again each week and save only new people"
                            type="button"
                          >
                            Repeat weekly
                          </button>
                        ) : null}
                        {isRetryableJob(selectedJob) ? (
                          <button
                            className="ui-button ui-button--primary"
                            disabled={retryingJobId === selectedJob.id}
                            onClick={() => handleRetryJob(selectedJob.id)}
                            title="Continue this job. Finished lists and saved leads are kept."
                            type="button"
                          >
                            {retryingJobId === selectedJob.id ? "Retrying..." : "Retry"}
                          </button>
                        ) : null}
                        {selectedJob.status === "completed" && selectedJobMetrics.failed ? (
                          <button
                            className="ui-button ui-button--primary"
                            disabled={retryingJobId === selectedJob.id}
                            onClick={() =>
                              handleRetryJob(selectedJob.id, { failedEnrichmentsOnly: true })
                            }
                            title="Fetch only the profiles that failed, then score them"
                            type="button"
                          >
                            {retryingJobId === selectedJob.id
                              ? "Queueing..."
                              : `Re-run ${selectedJobMetrics.failed} failed`}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className={`job-progress ${isActiveJob(selectedJob) ? "is-active" : ""}`}>
                      <div
                        className="job-progress__fill"
                        style={{
                          width:
                            selectedJob.status === "completed"
                              ? "100%"
                              : selectedJobMetrics.total
                                ? `${Math.max(selectedJobMetrics.percent, 6)}%`
                                : "18%",
                        }}
                      />
                    </div>

                    <div className="job-progress__meta">
                      <span>
                        {selectedJobMetrics.total
                          ? `${selectedJobMetrics.completed}/${selectedJobMetrics.total}`
                          : selectedJob.status === "completed"
                            ? "Done"
                            : isQueuedJob(selectedJob)
                              ? "Queued"
                              : "Running"}
                      </span>
                      <strong>{selectedJobMetrics.saved} saved to supabase</strong>
                    </div>

                    {selectedJob.chunkSalesNav ? (
                      <div className="chunk-plan-summary">
                        <div className="chunk-plan-summary__copy">
                          <span className="chunk-plan-summary__label">Sales Nav chunk plan</span>
                          <strong>
                            {selectedChunks.length
                              ? `${completedChunkLists.length}/${selectedChunks.length} chunks completed`
                              : selectedChunkPlan?.status === "failed"
                                ? "Chunk planning failed"
                                : "Building verified chunk links"}
                          </strong>
                          <p>
                            {chunkCooldownRemaining
                              ? `Cooling down before chunk ${chunkCooldown.beforeChunkNumber} · ${chunkCooldownRemaining} remaining`
                              : selectedChunks.length
                                ? `${formatCount(selectedChunkPlan.rootTotal)} original results · up to ${formatCount(selectedChunkPlan.chunkLimit)} per link · minimum ${MIN_CHUNK_COOLDOWN_MINUTES}-minute gap`
                                : selectedChunkPlan?.error || "Sales Navigator is being inspected before scraping begins."}
                          </p>
                        </div>
                        {selectedChunks.length ? (
                          <button
                            className="ui-button ui-button--secondary chunk-plan-summary__button"
                            onClick={() => setChunkPlanOpen(true)}
                            ref={chunkPlanTriggerRef}
                            type="button"
                          >
                            View logic &amp; {selectedChunks.length} links
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {selectedJob.stats?.reenrich?.error ? (
                      <p className="retry-note">
                        Re-running failed enrichments stopped: {selectedJob.stats.reenrich.error}
                      </p>
                    ) : null}

                    <div className="job-metrics">
                      <div className="metric-cell">
                        <span>Scraped Leads</span>
                        <strong>{selectedJobMetrics.total}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>In Enrichment</span>
                        <strong>{selectedJobMetrics.inEnrichment}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Enriched Count</span>
                        <strong>{selectedJobMetrics.succeeded}</strong>
                      </div>
                      <div className="metric-cell" title="Profiles copied from an earlier job">
                        <span>Reused Profiles</span>
                        <strong>{selectedJobMetrics.reused}</strong>
                      </div>
                      <div
                        className="metric-cell"
                        title="This product already has these people, so they were not saved again"
                      >
                        <span>Already Had</span>
                        <strong>{selectedJobMetrics.alreadyHad}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Failed Enrichment</span>
                        <strong>{selectedJobMetrics.failed}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Saved to DB</span>
                        <strong>{selectedJobMetrics.saved}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Avg Lead Score</span>
                        <strong>
                          <LeadScoreBadge
                            animate={selectedJob.status === "completed"}
                            decimals={1}
                            pendingLabel="-"
                            value={selectedJobMetrics.scoreAverage}
                          />
                        </strong>
                      </div>
                      <div className="metric-cell">
                        <span>Highest Score</span>
                        <strong>
                          <LeadScoreBadge
                            animate={selectedJob.status === "completed"}
                            pendingLabel="-"
                            value={selectedJobMetrics.scoreMax}
                          />
                        </strong>
                      </div>
                      <div className="metric-cell">
                        <span>Lowest Score</span>
                        <strong>
                          <LeadScoreBadge
                            animate={selectedJob.status === "completed"}
                            pendingLabel="-"
                            value={selectedJobMetrics.scoreMin}
                          />
                        </strong>
                      </div>
                    </div>

                    <div className="lead-table-shell">
                      <div className="lead-table__topbar">
                        <strong>Leads</strong>
                        <div className="lead-table__actions">
                          {canDownloadBasicLeads ? (
                            <button
                              className="ui-button ui-button--secondary"
                              disabled={downloadingKind === "basic"}
                              onClick={() => handleDownload(selectedJob.id, "basic")}
                              type="button"
                            >
                              {downloadingKind === "basic"
                                ? "Downloading..."
                                : "Download Basic Leads"}
                            </button>
                          ) : null}
                          {canDownloadEnrichedLeads ? (
                            <button
                              className="ui-button ui-button--secondary"
                              disabled={downloadingKind === "enriched"}
                              onClick={() => handleDownload(selectedJob.id, "enriched")}
                              type="button"
                            >
                              {downloadingKind === "enriched"
                                ? "Downloading..."
                                : "Download Enriched Leads"}
                            </button>
                          ) : null}
                          {leadsToCheck.length ? (
                            <button
                              aria-pressed={onlyLeadsToCheck}
                              className="ui-button ui-button--secondary"
                              onClick={() => setOnlyLeadsToCheck((current) => !current)}
                              title="Leads whose company, job title or location differs from the search"
                              type="button"
                            >
                              {onlyLeadsToCheck
                                ? "Show all leads"
                                : `Show ${leadsToCheck.length} to check`}
                            </button>
                          ) : null}
                          <span className="ghost-pill">
                            {loadingJobLeads ? "Loading..." : `${displayedLeads.length} shown`}
                          </span>
                        </div>
                      </div>

                      {displayedLeads.length ? (
                        <div className="lead-table__scroll">
                          <table className="lead-table">
                            <thead>
                              <tr>
                                <th>Lead</th>
                                <th>Job Title</th>
                                <th>Lead Score</th>
                                <th>Search Match</th>
                                <th>Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {displayedLeads.map((lead) => (
                                <Fragment key={leadKey(lead)}>
                                <tr className={`lead-row lead-row--${lead.status || "success"}`}>
                                  <td>
                                    <div className="lead-cell">
                                      {lead.imageUrl ? (
                                        <img
                                          alt={lead.fullName || "Lead"}
                                          className="lead-avatar lead-avatar--image"
                                          src={lead.imageUrl}
                                        />
                                      ) : (
                                        <span className="lead-avatar">{leadInitials(lead)}</span>
                                      )}
                                      <div className="lead-copy">
                                        <strong>{lead.fullName || "Unknown"}</strong>
                                      </div>
                                    </div>
                                  </td>
                                  <td>{lead.jobTitle || "-"}</td>
                                  <td>
                                    <LeadScoreBadge
                                      animate={lead.status === "success"}
                                      pendingLabel={
                                        lead.status === "running"
                                          ? "Scoring..."
                                          : lead.status === "failed" || lead.status === "skipped"
                                            ? "Not scored"
                                            : "-"
                                      }
                                      value={lead.leadScore}
                                    />
                                    {lead.geography ? (
                                      <button
                                        aria-expanded={openLeadKey === leadKey(lead)}
                                        aria-label={`Explain the score of ${lead.fullName || "this lead"}`}
                                        className="lead-why"
                                        onClick={() => toggleLeadInsight(lead)}
                                        type="button"
                                      >
                                        {openLeadKey === leadKey(lead) ? "Hide" : "Why?"}
                                      </button>
                                    ) : null}
                                  </td>
                                  <td>
                                    <SearchMatchBadge match={lead.searchMatch} />
                                  </td>
                                  <td>
                                    <span
                                      className={`status-badge status-badge--${lead.status || "success"}`}
                                    >
                                      {leadStatusLabel(lead.status)}
                                    </span>
                                  </td>
                                </tr>
                                {openLeadKey === leadKey(lead) ? (
                                  <tr className="lead-insight-row">
                                    <td colSpan={5}>
                                      <LeadInsight {...leadInsights[leadKey(lead)]} />
                                    </td>
                                  </tr>
                                ) : null}
                                </Fragment>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="empty-state empty-state--compact">
                          <strong>{loadingJobLeads ? "Loading leads" : "No leads yet"}</strong>
                          <p>
                            {loadingJobLeads
                              ? "Pulling saved rows and current enrichment progress."
                              : "Lead rows will appear here once the job loads or enriches them."}
                          </p>
                        </div>
                      )}
                    </div>

                    {selectedJob.errorMessage ? (
                      <div className="job-error">
                        <strong>Job Error</strong>
                        <p>{selectedJob.errorMessage}</p>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="empty-state">
                    <strong>Pick an execution</strong>
                    <p>Select a job from the history rail to inspect its progress and leads.</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="empty-state">
              <strong>No jobs yet</strong>
              <p>Queue the first job to start tracking runs here.</p>
            </div>
          )}
        </section>
      </div>

      {chunkPlanOpen && selectedJob && selectedChunks.length ? (
        <div
          className="chunk-plan-modal"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setChunkPlanOpen(false);
          }}
        >
          <section
            aria-describedby="product-chunk-plan-description"
            aria-labelledby="product-chunk-plan-title"
            aria-modal="true"
            className="chunk-plan-dialog"
            ref={chunkPlanDialogRef}
            role="dialog"
          >
            <header className="chunk-plan-dialog__header">
              <div>
                <p className="eyebrow">Verified Sales Navigator plan</p>
                <h2 id="product-chunk-plan-title">How {selectedJob.productName} is chunked</h2>
                <p id="product-chunk-plan-description">
                  One large source search becomes a checked set of smaller, sequential HeyReach
                  jobs, followed by one merged and deduplicated result.
                </p>
              </div>
              <button
                aria-label="Close chunk plan"
                className="chunk-plan-dialog__close"
                onClick={() => setChunkPlanOpen(false)}
                ref={chunkPlanCloseRef}
                type="button"
              >
                Close
              </button>
            </header>

            <div className="chunk-plan-dialog__body">
              <div className="chunk-plan-stats" aria-label="Chunk plan totals">
                <div><span>Original results</span><strong>{formatCount(selectedChunkPlan.rootTotal)}</strong></div>
                <div><span>Verified links</span><strong>{selectedChunks.length}</strong></div>
                <div><span>Per-link ceiling</span><strong>{formatCount(selectedChunkPlan.chunkLimit)}</strong></div>
                <div><span>Completed</span><strong>{completedChunkLists.length}/{selectedChunks.length}</strong></div>
              </div>

              <section className="chunk-plan-section">
                <div className="chunk-plan-section__heading">
                  <div>
                    <span className="chunk-plan-section__kicker">Execution model</span>
                    <h3>What happens, in order</h3>
                  </div>
                  <span className="chunk-plan-safety-pill">5 min minimum gap</span>
                </div>
                <ol className="chunk-plan-steps">
                  <li><span>01</span><div><strong>Inspect the source search</strong><p>The selected GoLogin session opens Sales Navigator and reads the live count and available facets.</p></div></li>
                  <li><span>02</span><div><strong>Divide into complete branches</strong><p>Available facets are combined into non-overlapping include/exclude branches until each fits under 2,500.</p></div></li>
                  <li><span>03</span><div><strong>Verify every created link</strong><p>Every candidate link is counted before use; oversized branches are split again and the final set is saved here.</p></div></li>
                  <li><span>04</span><div><strong>Scrape sequentially</strong><p>HeyReach receives one link at a time and the worker records its list ID, account, and captured count.</p></div></li>
                  <li><span>05</span><div><strong>Cool down between requests</strong><p>Chunk 2 and later—and every retry—wait at least 15 minutes. The countdown remains visible and Stop stays available.</p></div></li>
                  <li><span>06</span><div><strong>Merge, deduplicate, and save</strong><p>All lists are fetched, duplicates are removed by LinkedIn identity, then the normal enrichment, scoring, and save pipeline runs.</p></div></li>
                </ol>
              </section>

              <section className="chunk-plan-section">
                <div className="chunk-plan-section__heading">
                  <div>
                    <span className="chunk-plan-section__kicker">Created link set</span>
                    <h3>{selectedChunks.length} verified Sales Navigator links</h3>
                  </div>
                  <button className="ui-button ui-button--secondary" onClick={handleCopyChunkLinks} type="button">
                    {chunkLinksCopied ? "Copied" : "Copy all links"}
                  </button>
                </div>

                {chunkCooldownRemaining ? (
                  <div className="chunk-cooldown-banner" role="status">
                    <strong>Cooldown in progress</strong>
                    <span>Chunk {chunkCooldown.beforeChunkNumber} begins in {chunkCooldownRemaining}</span>
                  </div>
                ) : null}

                <div className="chunk-link-list" role="list">
                  {selectedChunks.map((chunk, index) => {
                    const runStatus = chunkRunStatus(selectedJob, index, completedChunkIndexes);
                    const completedList = completedChunkLists.find(
                      (item) => Number(item?.chunkIndex) === index,
                    );
                    return (
                      <article className="chunk-link-row" key={`${chunk.chunk || index}-${chunk.url}`} role="listitem">
                        <span className="chunk-link-row__number">{String(index + 1).padStart(2, "0")}</span>
                        <div className="chunk-link-row__copy">
                          <div className="chunk-link-row__top">
                            <strong>Chunk {index + 1}</strong>
                            <span className={`chunk-status chunk-status--${runStatus}`}>{runStatus}</span>
                          </div>
                          <p>{formatChunkLogic(chunk.logic)}</p>
                          <span>
                            {formatCount(chunk.total)} expected
                            {completedList?.leadCount !== undefined ? ` · ${formatCount(completedList.leadCount)} captured` : ""}
                            {completedList?.listId ? ` · List ${completedList.listId}` : ""}
                          </span>
                        </div>
                        <a className="chunk-link-row__link" href={chunk.url} rel="noreferrer" target="_blank">Open link</a>
                      </article>
                    );
                  })}
                </div>
              </section>
            </div>

            <footer className="chunk-plan-dialog__footer">
              <span>
                {selectedChunkPlan.possibleOverlap
                  ? "Planner warning: this set may contain overlap."
                  : selectedChunkPlan.possibleCoverageGap
                    ? "Planner warning: this set may have a coverage gap."
                    : "Planner checks report no overlap or coverage gap."}
              </span>
              <button className="ui-button ui-button--primary" onClick={() => setChunkPlanOpen(false)} type="button">Done</button>
            </footer>
          </section>
        </div>
      ) : null}
    </main>
  );
}
