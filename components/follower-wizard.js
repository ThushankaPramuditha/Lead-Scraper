"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { canSkipPositionSetup } from "../lib/follower-position.js";

const JOBS_PAGE_SIZE = 12;
// GoLogin accounts can hold hundreds of profiles, so the menu renders a slice.
const GOLOGIN_VISIBLE_LIMIT = 50;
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

  return `/api/follower-jobs?${params.toString()}`;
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
  return job?.status === "pending" || job?.status === "queued";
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
  const total = Number(fetch.leadCount || enrichment.total || job?.stats?.currentLeadCount || 0);
  const completed = Number(enrichment.completed || 0);
  const saved = Number(save.insertedCount || 0);
  const succeeded = Number(enrichment.succeeded || 0);
  const failed = Number(enrichment.failed || 0);
  const skipped = Number(enrichment.skipped || 0);
  const alreadyHad = Number(enrichment.alreadyHad || 0);
  const reused = Number(enrichment.reused || 0);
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
  };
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

  if (status === "pending" || status === "queued") {
    return "Queued";
  }

  return status || "idle";
}

function leadStatusLabel(status) {
  if (status === "already_had") {
    return "Already Had";
  }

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

  if (!Number.isFinite(ready)) {
    return null;
  }

  const seconds = Math.max(0, Math.ceil((ready - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;

  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function chunkRunStatus(job, chunkIndex, completedChunkIndexes) {
  if (completedChunkIndexes.has(chunkIndex)) {
    return "completed";
  }

  const activeChunkIndex = Number(
    job?.stepCounts?.settle?.chunkIndex ?? job?.stepCounts?.scrape?.chunkIndex,
  );

  if (job?.status === "running" && activeChunkIndex === chunkIndex) {
    return job?.phase === "chunk-cooldown" ? "cooldown" : "running";
  }

  if (
    (job?.status === "failed" || job?.status === "cancelled") &&
    activeChunkIndex === chunkIndex
  ) {
    return "stopped";
  }

  return "pending";
}

export default function FollowerWizard({ commitInfo, userEmail, followersSearchUrl }) {
  const [accounts, setAccounts] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [jobsPagination, setJobsPagination] = useState(defaultJobsPagination());
  const [activeJob, setActiveJob] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState("");
  const [jobLeads, setJobLeads] = useState({ items: [] });
  const [companyUrl, setCompanyUrl] = useState("");
  const [resolvedCompany, setResolvedCompany] = useState(null);
  const [resolvingCompany, setResolvingCompany] = useState(false);
  const [companyError, setCompanyError] = useState("");
  const [senderChoice, setSenderChoice] = useState("");
  const [goLoginProfiles, setGoLoginProfiles] = useState([]);
  const [goLoginChoice, setGoLoginChoice] = useState("");
  const [goLoginMenuOpen, setGoLoginMenuOpen] = useState(false);
  const [goLoginSearch, setGoLoginSearch] = useState("");
  const [goLoginError, setGoLoginError] = useState("");
  const [companyChange, setCompanyChange] = useState(null);
  const [changingCompany, setChangingCompany] = useState(false);
  const [searchUrl, setSearchUrl] = useState("");
  const [searchUrlTouched, setSearchUrlTouched] = useState(false);
  const [doNotFunnel, setDoNotFunnel] = useState(false);
  const [message, setMessage] = useState("Loading...");
  const [messageTone, setMessageTone] = useState("neutral");
  const [senderMenuOpen, setSenderMenuOpen] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [loadingJobLeads, setLoadingJobLeads] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [stoppingJobId, setStoppingJobId] = useState("");
  const [retryingJobId, setRetryingJobId] = useState("");
  const [downloadingKind, setDownloadingKind] = useState("");
  const [chunkPlanOpen, setChunkPlanOpen] = useState(false);
  const [chunkLinksCopied, setChunkLinksCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const senderMenuRef = useRef(null);
  const goLoginMenuRef = useRef(null);
  const chunkPlanTriggerRef = useRef(null);
  const chunkPlanDialogRef = useRef(null);
  const chunkPlanCloseRef = useRef(null);

  // Resolve the company URL to a URN through RapidAPI as the user types, so they
  // never have to look the URN up by hand.
  useEffect(() => {
    const trimmedUrl = companyUrl.trim();

    if (!trimmedUrl) {
      setResolvedCompany(null);
      setCompanyError("");
      setResolvingCompany(false);
      return undefined;
    }

    if (resolvedCompany && resolvedCompany.requestedUrl === trimmedUrl) {
      return undefined;
    }

    let cancelled = false;
    setResolvingCompany(true);
    setCompanyError("");

    const timer = setTimeout(() => {
      fetchJson(`/api/linkedin-company?url=${encodeURIComponent(trimmedUrl)}`)
        .then((response) => {
          if (cancelled) {
            return;
          }

          setResolvedCompany({ ...response.company, requestedUrl: trimmedUrl });
          setCompanyError("");
        })
        .catch((error) => {
          if (cancelled) {
            return;
          }

          setResolvedCompany(null);
          setCompanyError(
            error instanceof Error ? error.message : "Could not resolve that company URL",
          );
        })
        .finally(() => {
          if (!cancelled) {
            setResolvingCompany(false);
          }
        });
    }, 600);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [companyUrl, resolvedCompany]);

  // The follow filter always targets the sender profile's own company, so the URL
  // is a fixed template that is prefilled but stays editable.
  useEffect(() => {
    if (!searchUrlTouched) {
      setSearchUrl(followersSearchUrl);
    }
  }, [followersSearchUrl, searchUrlTouched]);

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
    if (!senderChoice) {
      return;
    }

    const hasSelectedSender = accounts.some(
      (account) => String(account.id) === String(senderChoice),
    );

    if (!hasSelectedSender) {
      setSenderChoice("");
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
    if (!goLoginChoice) {
      return;
    }

    if (!goLoginProfiles.some((profile) => profile.id === goLoginChoice)) {
      setGoLoginChoice("");
    }
  }, [goLoginProfiles, goLoginChoice]);

  useEffect(() => {
    if (!goLoginMenuOpen) {
      return undefined;
    }

    function handlePointerDown(event) {
      if (!goLoginMenuRef.current?.contains(event.target)) {
        setGoLoginMenuOpen(false);
      }
    }

    function handleEscape(event) {
      if (event.key === "Escape") {
        setGoLoginMenuOpen(false);
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleEscape);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [goLoginMenuOpen]);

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
    setChunkPlanOpen(false);
    setChunkLinksCopied(false);
  }, [selectedJobId]);

  useEffect(() => {
    if (!chunkPlanOpen) {
      return undefined;
    }

    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement;
    document.body.style.overflow = "hidden";
    chunkPlanCloseRef.current?.focus();

    function handleDialogKeyDown(event) {
      if (event.key === "Escape") {
        setChunkPlanOpen(false);
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusable = chunkPlanDialogRef.current?.querySelectorAll(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );

      if (!focusable?.length) {
        return;
      }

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

    document.addEventListener("keydown", handleDialogKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleDialogKeyDown);
      if (previousFocus instanceof HTMLElement) {
        previousFocus.focus();
      } else {
        chunkPlanTriggerRef.current?.focus();
      }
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
  // A completed change only applies to the exact company + profile it was made
  // against, so switching either one discards it.
  useEffect(() => {
    if (!companyChange) {
      return;
    }

    const stillMatches =
      companyChange.companyUrn === resolvedCompany?.companyUrn &&
      companyChange.goLoginProfileId === goLoginChoice;

    if (!stillMatches) {
      setCompanyChange(null);
    }
  }, [companyChange, resolvedCompany, goLoginChoice]);

  const selectedGoLoginProfile = useMemo(
    () => goLoginProfiles.find((profile) => profile.id === goLoginChoice) || null,
    [goLoginProfiles, goLoginChoice],
  );
  const filteredGoLoginProfiles = useMemo(() => {
    const term = goLoginSearch.trim().toLowerCase();

    if (!term) {
      return goLoginProfiles;
    }

    return goLoginProfiles.filter((profile) =>
      [profile.name, profile.notes, profile.osLabel]
        .filter(Boolean)
        .some((field) => field.toLowerCase().includes(term)),
    );
  }, [goLoginProfiles, goLoginSearch]);
  const displayedLeads = useMemo(
    () => (Array.isArray(jobLeads.items) ? jobLeads.items : []),
    [jobLeads],
  );
  const executionRangeLabel = useMemo(
    () => formatPageRange(jobsPagination, jobs.length),
    [jobs, jobsPagination],
  );
  const usesDefaultSearchUrl = searchUrl.trim() === String(followersSearchUrl || "").trim();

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

    // GoLogin is loaded alongside the rest but is allowed to fail on its own, so a
    // GoLogin outage cannot take down the whole composer.
    const [accountsResponse, jobsResponse, goLoginResult] = await Promise.all([
      fetchJson("/api/accounts"),
      fetchJson(buildJobsUrl(1, JOBS_PAGE_SIZE)),
      fetchJson("/api/gologin-profiles").then(
        (response) => ({ ok: true, response }),
        (error) => ({ ok: false, error }),
      ),
    ]);

    setAccounts(accountsResponse.items || []);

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

  async function loadJobs({
    silent = false,
    page = jobsPagination.page,
    autoSelectFirst = false,
  } = {}) {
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
      const response = await fetchJson(`/api/follower-jobs/${jobId}/leads`);
      setJobLeads({ items: response.items || [] });
    } finally {
      if (!silent) {
        setLoadingJobLeads(false);
      }
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  function handleResetSearchUrl() {
    setSearchUrl(followersSearchUrl);
    setSearchUrlTouched(false);
    updateMessage("Search URL reset to the follower template", "neutral");
  }

  async function handleChangeCompany() {
    if (!resolvedCompany?.companyUrn) {
      updateMessage("Resolve a company URL first.", "error");
      return;
    }

    if (!goLoginChoice) {
      updateMessage("Select a GoLogin profile first.", "error");
      return;
    }

    setChangingCompany(true);
    updateMessage("Changing company on the LinkedIn profile, this takes a minute...", "neutral");

    try {
      const response = await fetchJson("/api/follower-jobs/change-company", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          companyUrl: resolvedCompany.linkedinUrl || companyUrl.trim(),
          goLoginProfileId: goLoginChoice,
          goLoginProfileName: selectedGoLoginProfile?.name || null,
        }),
      });

      setCompanyChange({
        ...response.position,
        companyUrn: response.company.companyUrn,
        companyName: response.company.name,
        goLoginProfileId: goLoginChoice,
        goLoginProfileName: selectedGoLoginProfile?.name || null,
      });
      updateMessage(
        `Company changed to ${response.company.name} on ${response.position.vanityName}`,
        "success",
      );
    } catch (error) {
      updateMessage(
        error instanceof Error ? error.message : "Failed to change the company",
        "error",
      );
    } finally {
      setChangingCompany(false);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();

    const nextCompanyUrl = companyUrl.trim();
    const nextSearchUrl = searchUrl.trim();

    if (!nextCompanyUrl) {
      updateMessage("A LinkedIn company URL is required.", "error");
      return;
    }

    if (resolvingCompany) {
      updateMessage("Still resolving the company, one moment.", "neutral");
      return;
    }

    if (!resolvedCompany?.companyUrn) {
      updateMessage(
        companyError || "Resolve the company URL before queueing the job.",
        "error",
      );
      return;
    }

    if (!senderChoice) {
      updateMessage(
        "Select the HeyReach profile whose company followers should be scraped.",
        "error",
      );
      return;
    }

    if (!goLoginChoice) {
      updateMessage(
        "Select a GoLogin profile — its LinkedIn position is set before the scrape runs.",
        "error",
      );
      return;
    }

    if (!nextSearchUrl) {
      updateMessage("Search URL is required.", "error");
      return;
    }

    setSubmitting(true);
    updateMessage("Creating follower job...", "neutral");

    try {
      await fetchJson("/api/follower-jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          searchUrl: nextSearchUrl,
          companyUrl: resolvedCompany.linkedinUrl || nextCompanyUrl,
          senderChoice,
          goLoginProfileId: goLoginChoice || null,
          goLoginProfileName: selectedGoLoginProfile?.name || null,
          manualPosition: companyChange,
          doNotFunnel,
        }),
      });

      const usedManualChange = Boolean(companyChange);
      setCompanyChange(null);
      await loadJobs({ silent: true, page: 1, autoSelectFirst: true });
      updateMessage(
        usedManualChange
          ? "Follower job created — company already set, it will be kept"
          : "Follower job created",
        "success",
      );
    } catch (error) {
      if (error?.status === 409 && error?.payload?.activeJob) {
        await loadJobs({ silent: true, page: jobsPagination.page });
        updateMessage("A follower job is already running.", "error");
      } else {
        updateMessage(
          error instanceof Error ? error.message : "Failed to create follower job",
          "error",
        );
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
      await fetchJson(`/api/follower-jobs/${jobId}`, { method: "DELETE" });
      await loadJobs({ silent: true, page: jobsPagination.page });
      updateMessage("Job stopped", "success");
    } catch (error) {
      updateMessage(error instanceof Error ? error.message : "Failed to stop job", "error");
    } finally {
      setStoppingJobId("");
    }
  }

  async function handleRetryJob(jobId) {
    if (!jobId) {
      return;
    }

    setRetryingJobId(jobId);
    updateMessage("Re-queueing job...", "neutral");

    try {
      const response = await fetchJson(`/api/follower-jobs/${jobId}/retry`, {
        method: "POST",
      });
      await loadJobs({ silent: true, page: jobsPagination.page });

      const notes = [
        response.skippedPosition ? "profile setup already done, skipping it" : null,
        response.reusedListId ? `reusing list ${response.reusedListId}` : null,
      ].filter(Boolean);

      updateMessage(
        notes.length ? `Job re-queued — ${notes.join(", ")}` : "Job re-queued",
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
      const response = await fetch(
        `/api/follower-jobs/${jobId}/download?kind=${encodeURIComponent(kind)}`,
      );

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
      const filename = filenameMatch?.[1] || `${kind}-follower-leads.csv`;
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

  async function handleCopyChunkLinks() {
    const links = selectedChunks.map((chunk) => chunk?.url).filter(Boolean);

    if (!links.length) {
      return;
    }

    try {
      await navigator.clipboard.writeText(links.join("\n"));
      setChunkLinksCopied(true);
      window.setTimeout(() => setChunkLinksCopied(false), 2500);
    } catch {
      setChunkLinksCopied(false);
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

  return (
    <main className="app-shell app-shell--followers">
      <div className="dashboard">
        <header className="topbar">
          <div className="topbar__brand">
            <span aria-label="Heyreach X TeamRocket" className="brand-mark" role="img">
              <img alt="" className="brand-mark__rocket" src="/wtrxheyreach.png" />
              <img alt="" className="brand-mark__heyreach" src="/wtrxheyreach.png" />
            </span>
            <div className="topbar__copy">
              <p className="eyebrow">Follower Queue</p>
              <h1>Company Follower Scraper</h1>
            </div>
          </div>

          <div className="topbar__actions">
            <nav aria-label="Sections" className="section-nav">
              <a className="section-nav__tab" href="/">
                Product
              </a>
              <span aria-current="page" className="section-nav__tab is-active">
                Followers
              </span>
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
                <h2>New Follower Job</h2>
                <p>Scrapes people who follow the selected profile&apos;s company.</p>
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
                <span className="field__label-row">
                  <span>Company URL</span>
                  <span className="field__hint">
                    {resolvingCompany ? (
                      <span className="hint-pill hint-pill--busy">Resolving...</span>
                    ) : resolvedCompany ? (
                      <span className="hint-pill hint-pill--ok">Resolved</span>
                    ) : null}
                  </span>
                </span>
                <input
                  name="companyUrl"
                  onChange={(event) => setCompanyUrl(event.target.value)}
                  placeholder="https://www.linkedin.com/company/zeebroo/"
                  type="text"
                  value={companyUrl}
                  required
                />
              </label>

              {companyError ? (
                <div className="company-card company-card--error">
                  <strong>Could not resolve that company</strong>
                  <p>{companyError}</p>
                </div>
              ) : resolvedCompany ? (
                <div className="company-card">
                  {resolvedCompany.logoUrl ? (
                    <img
                      alt={`${resolvedCompany.name} logo`}
                      className="company-card__logo"
                      src={resolvedCompany.logoUrl}
                    />
                  ) : (
                    <span className="company-card__logo company-card__logo--empty">
                      {String(resolvedCompany.name || "?").charAt(0).toUpperCase()}
                    </span>
                  )}
                  <div className="company-card__copy">
                    <div className="company-card__title">
                      <strong>{resolvedCompany.name}</strong>
                      {resolvedCompany.isVerified ? (
                        <span className="hint-pill hint-pill--ok">Verified</span>
                      ) : null}
                    </div>
                    {resolvedCompany.tagline ? <p>{resolvedCompany.tagline}</p> : null}
                    <div className="company-card__meta">
                      <span className="company-card__urn">
                        URN <strong>{resolvedCompany.companyUrn}</strong>
                      </span>
                      {resolvedCompany.followerCount !== null &&
                      resolvedCompany.followerCount !== undefined ? (
                        <span>
                          {resolvedCompany.followerCount.toLocaleString()} followers
                        </span>
                      ) : null}
                      {resolvedCompany.industries?.length ? (
                        <span>{resolvedCompany.industries[0]}</span>
                      ) : null}
                      {resolvedCompany.location ? (
                        <span>{resolvedCompany.location}</span>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="field">
                <span>HeyReach Profile</span>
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
                              alt={`${selectedSenderAccount.fullName || "Profile"} avatar`}
                              className="sender-avatar sender-avatar--image"
                              src={selectedSenderAccount.avatarUrl}
                            />
                          ) : (
                            <span className="sender-avatar">
                              {accountInitials(selectedSenderAccount)}
                            </span>
                          )}
                          <span className="sender-picker__copy">
                            <strong>{selectedSenderAccount.fullName || "Unknown profile"}</strong>
                            <small>{selectedSenderAccount.emailAddress || "No email"}</small>
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="sender-avatar sender-avatar--empty">?</span>
                          <span className="sender-picker__copy">
                            <strong>Select a profile</strong>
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
                      {accounts.length ? (
                        accounts.map((account) => (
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
                                alt={`${account.fullName || "Profile"} avatar`}
                                className="sender-avatar sender-avatar--image"
                                src={account.avatarUrl}
                              />
                            ) : (
                              <span className="sender-avatar">{accountInitials(account)}</span>
                            )}
                            <span className="sender-picker__copy">
                              <strong>{account.fullName || "Unknown profile"}</strong>
                              <small>
                                {account.emailAddress || account.username || "No email"}
                              </small>
                            </span>
                          </button>
                        ))
                      ) : (
                        <div className="sender-option sender-option--empty">
                          <span className="sender-picker__copy">
                            <strong>No eligible profiles</strong>
                            <small>Connect a valid Sales Navigator account in Heyreach.</small>
                          </span>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="field">
                <span className="field__label-row">
                  <span>GoLogin Profile</span>
                  <span className="field__hint">
                    {goLoginError ? (
                      <span className="hint-pill hint-pill--reset">Unavailable</span>
                    ) : goLoginProfiles.length ? (
                      <span className="hint-pill hint-pill--auto">
                        {goLoginProfiles.length} profiles
                      </span>
                    ) : null}
                  </span>
                </span>
                <div className="sender-picker" ref={goLoginMenuRef}>
                  <button
                    aria-expanded={goLoginMenuOpen}
                    className={`sender-picker__trigger${goLoginMenuOpen ? " is-open" : ""}`}
                    disabled={Boolean(goLoginError)}
                    onClick={() => setGoLoginMenuOpen((open) => !open)}
                    type="button"
                  >
                    <span className="sender-picker__value">
                      <span className="sender-avatar sender-avatar--gologin">
                        {selectedGoLoginProfile
                          ? String(selectedGoLoginProfile.name || "?")
                              .replace(/^\[[^\]]*\]\s*/, "")
                              .charAt(0)
                              .toUpperCase() || "G"
                          : "G"}
                      </span>
                      <span className="sender-picker__copy">
                        <strong>
                          {selectedGoLoginProfile
                            ? selectedGoLoginProfile.name
                            : goLoginError
                              ? "GoLogin unavailable"
                              : "Select a GoLogin profile"}
                        </strong>
                        <small>
                          {selectedGoLoginProfile
                            ? [
                                selectedGoLoginProfile.osLabel,
                                selectedGoLoginProfile.notes,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "No notes"
                            : goLoginError
                              ? goLoginError
                              : goLoginProfiles.length
                                ? `${goLoginProfiles.length} profiles available`
                                : "Loading profiles..."}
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
                            className={`sender-option${
                              profile.id === goLoginChoice ? " is-selected" : ""
                            }`}
                            key={profile.id}
                            onClick={() => {
                              setGoLoginChoice(profile.id);
                              setGoLoginMenuOpen(false);
                            }}
                            type="button"
                          >
                            <span className="sender-avatar sender-avatar--gologin">
                              {String(profile.name || "?")
                                .replace(/^\[[^\]]*\]\s*/, "")
                                .charAt(0)
                                .toUpperCase() || "G"}
                            </span>
                            <span className="sender-picker__copy">
                              <strong>{profile.name}</strong>
                              <small>
                                {[profile.osLabel, profile.notes]
                                  .filter(Boolean)
                                  .join(" · ") || "No notes"}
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
                          Showing {GOLOGIN_VISIBLE_LIMIT} of {filteredGoLoginProfiles.length}
                          {" "}matches. Keep typing to narrow it down.
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="change-company">
                <div className="change-company__copy">
                  <strong>Change company only</strong>
                  <p>
                    Sets the position on the selected profile now, without scraping.
                    Queue a job afterwards and it will skip setup and keep the company.
                  </p>
                </div>
                <button
                  className="ui-button ui-button--secondary"
                  disabled={
                    changingCompany ||
                    submitting ||
                    !resolvedCompany?.companyUrn ||
                    !goLoginChoice
                  }
                  onClick={handleChangeCompany}
                  type="button"
                >
                  {changingCompany ? "Changing..." : "Change Company"}
                </button>
              </div>

              {companyChange ? (
                <div className="company-card company-card--done">
                  <span className="company-card__logo company-card__logo--empty">✓</span>
                  <div className="company-card__copy">
                    <div className="company-card__title">
                      <strong>Company already changed</strong>
                      <span className="hint-pill hint-pill--ok">Will be kept</span>
                    </div>
                    <p>
                      {companyChange.companyName} is set on {companyChange.vanityName}. If you
                      queue a job now it skips profile setup and will not revert afterwards.
                    </p>
                    <div className="company-card__meta">
                      <span>{companyChange.goLoginProfileName || "GoLogin profile"}</span>
                      {companyChange.positionId ? (
                        <span>Position {companyChange.positionId}</span>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              <label className="field">
                <span className="field__label-row">
                  <span>Sales Nav URL</span>
                  <span className="field__hint">
                    {usesDefaultSearchUrl ? (
                      <span className="hint-pill hint-pill--auto">Auto-filled</span>
                    ) : (
                      <button
                        className="hint-pill hint-pill--reset"
                        onClick={handleResetSearchUrl}
                        type="button"
                      >
                        Edited · Reset
                      </button>
                    )}
                  </span>
                </span>
                <textarea
                  name="searchUrl"
                  onChange={(event) => {
                    setSearchUrl(event.target.value);
                    setSearchUrlTouched(true);
                  }}
                  rows={6}
                  value={searchUrl}
                  required
                />
                <small className="field__note">
                  The follow filter always resolves to the selected profile&apos;s own company.
                  Edit only if you need a different Sales Nav search.
                </small>
              </label>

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
                  <small>Save this scrape to the isolated do-not-funnel follower table.</small>
                </span>
              </label>

              <div className="composer-footer">
                <div className={`inline-message inline-message--${messageTone}`}>
                  {loadingInitial ? "Loading..." : message}
                </div>
                <button
                  className="ui-button ui-button--primary"
                  disabled={loadingInitial || submitting || changingCompany}
                  type="submit"
                >
                  {submitting
                    ? "Queueing..."
                    : companyChange
                      ? "Queue Job (skip setup)"
                      : "Queue Follower Job"}
                </button>
              </div>
            </form>
          </section>

          <aside className="workspace-side">
            <section className="surface surface--summary">
              <div className="surface__header">
                <div>
                  <h2>Overview</h2>
                  <p>Live follower worker and execution state.</p>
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
                <div className="active-panel__company">
                  {activeJob?.companyProfile?.logoUrl ? (
                    <img
                      alt={`${activeJob.companyName || "Company"} logo`}
                      className="company-card__logo company-card__logo--xs"
                      src={activeJob.companyProfile.logoUrl}
                    />
                  ) : null}
                  <strong>{activeJob?.companyName || "Nothing running"}</strong>
                </div>
                <p>
                  {activeJob
                    ? `${formatPhase(activeJob.phase)} · ${formatDuration(activeJob.createdAt, now)}`
                    : "Queue a follower job to begin."}
                </p>
                {activeJob?.listId ? (
                  <span className="detail-text">Heyreach list ID: {activeJob.listId}</span>
                ) : null}
              </div>
            </section>
          </aside>
        </section>

        <section className="surface surface--jobs">
          <div className="surface__header">
            <div>
              <h2>Follower Job Tracker</h2>
              <p>Browse recent and older follower executions, then inspect one in detail.</p>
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
                          <strong>{job.companyName || "Untitled Company"}</strong>
                          <span className={`status-badge status-badge--${job.status}`}>
                            {statusLabel(job.status)}
                          </span>
                        </div>

                        <p>
                          {job.createdByEmail || "Unknown owner"}
                          {job.doNotFunnel ? " · DO NOT FUNNEL" : ""}
                        </p>

                        <div className="job-list-item__meta">
                          <span>{formatDate(job.createdAt)}</span>
                          <span>{formatPhase(job.phase)}</span>
                        </div>

                        <div className="job-list-item__footer">
                          <span>{metrics.saved} saved</span>
                          <span>
                            {job.companyUrn
                              ? `URN ${job.companyUrn}`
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
                      {selectedJob.companyProfile?.logoUrl ? (
                        <img
                          alt={`${selectedJob.companyName || "Company"} logo`}
                          className="company-card__logo company-card__logo--sm"
                          src={selectedJob.companyProfile.logoUrl}
                        />
                      ) : null}
                      <div className="job-card__copy">
                        <div className="job-card__title-row">
                          <h3>{selectedJob.companyName || "Untitled Company"}</h3>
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
                        <span className="detail-text">
                          {[
                            selectedJob.companyUrn
                              ? `Company URN: ${selectedJob.companyUrn}`
                              : null,
                            selectedJob.listId
                              ? (selectedJob.stepCounts?.settle?.lists?.length || 1) > 1
                                ? `Heyreach lists: ${selectedJob.stepCounts.settle.lists.length}`
                                : `Heyreach list ID: ${selectedJob.listId}`
                              : null,
                            selectedJob.goLoginProfile?.name
                              ? `GoLogin: ${selectedJob.goLoginProfile.name}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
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
                        {isRetryableJob(selectedJob) ? (
                          <button
                            className="ui-button ui-button--primary"
                            disabled={retryingJobId === selectedJob.id}
                            onClick={() => handleRetryJob(selectedJob.id)}
                            title={
                              canSkipPositionSetup(selectedJob.stepCounts)
                                ? "Profile setup is already done, so the retry goes straight to scraping"
                                : "Re-queue this job"
                            }
                            type="button"
                          >
                            {retryingJobId === selectedJob.id ? "Retrying..." : "Retry"}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="step-strip">
                      {[
                        { key: "position", label: "Profile Setup" },
                        { key: "chunking", label: "Auto Chunk" },
                        { key: "scrape", label: "Heyreach Scrape" },
                        { key: "settle", label: "Settle" },
                        { key: "fetch", label: "Fetch" },
                        { key: "enrichment", label: "Enrich" },
                        { key: "save", label: "Save" },
                        { key: "cleanup", label: "Revert Profile" },
                      ].map((step) => {
                        const status = selectedJob.stepCounts?.[step.key]?.status || "pending";

                        return (
                          <span
                            className={`step-chip step-chip--${status}`}
                            key={step.key}
                            title={`${step.label}: ${status}`}
                          >
                            {step.label}
                          </span>
                        );
                      })}
                    </div>

                    {selectedChunks.length ? (
                      <div className="chunk-plan-summary">
                        <div className="chunk-plan-summary__copy">
                          <span className="chunk-plan-summary__label">Sales Nav chunk plan</span>
                          <strong>
                            {completedChunkLists.length}/{selectedChunks.length} chunks completed
                          </strong>
                          <p>
                            {chunkCooldownRemaining
                              ? `Cooling down before chunk ${chunkCooldown.beforeChunkNumber} · ${chunkCooldownRemaining} remaining`
                              : `${formatCount(selectedChunkPlan.rootTotal)} original results · up to ${formatCount(selectedChunkPlan.chunkLimit)} per link · minimum ${MIN_CHUNK_COOLDOWN_MINUTES}-minute gap`}
                          </p>
                        </div>
                        <button
                          className="ui-button ui-button--secondary chunk-plan-summary__button"
                          onClick={() => setChunkPlanOpen(true)}
                          ref={chunkPlanTriggerRef}
                          type="button"
                        >
                          View logic &amp; {selectedChunks.length} links
                        </button>
                      </div>
                    ) : null}

                    {isRetryableJob(selectedJob) ? (
                      <p className="retry-note">
                        {canSkipPositionSetup(selectedJob.stepCounts)
                          ? "Retry skips profile setup and goes straight to scraping."
                          : "Retry runs the job again from profile setup."}
                        {selectedJob.stepCounts?.settle?.status === "completed" &&
                        selectedJob.listId
                          ? ` It reuses ${
                              selectedJob.stepCounts?.settle?.lists?.length || 1
                            } Heyreach list${
                              (selectedJob.stepCounts?.settle?.lists?.length || 1) === 1
                                ? ""
                                : "s"
                            } instead of running a new search.`
                          : ""}
                        {selectedJob.retryCount
                          ? ` Retried ${selectedJob.retryCount} time${
                              selectedJob.retryCount === 1 ? "" : "s"
                            } already.`
                          : ""}
                      </p>
                    ) : null}

                    {selectedJob.stepCounts?.cleanup?.status === "failed" ? (
                      <div className="job-error">
                        <strong>Profile Revert Failed</strong>
                        <p>
                          {selectedJob.stepCounts.cleanup.error}{" "}
                          {selectedJob.status === "completed" ? "The leads were saved, but position" : "Position"}{" "}
                          {selectedJob.stepCounts.cleanup.positionId || "(unknown)"} may
                          still be on the LinkedIn profile — remove it by hand.
                        </p>
                      </div>
                    ) : null}

                    {selectedJob.stepCounts?.cleanup?.status === "skipped" ? (
                      <div className="retry-note">
                        {selectedJob.stepCounts.cleanup.reason === "manual_company_change"
                          ? "Profile revert was skipped because Change Company was used—the selected company position is being kept on this LinkedIn profile."
                          : "Profile revert was skipped—the position id was not captured when it was added, so it could not be removed automatically. Check the LinkedIn profile and remove it by hand."}
                      </div>
                    ) : null}

                    {selectedJob.stepCounts?.position?.status === "failed" &&
                    selectedJob.stepCounts?.position?.error ? (
                      <div className="job-error">
                        <strong>Profile Setup Failed</strong>
                        <p>{selectedJob.stepCounts.position.error}</p>
                      </div>
                    ) : null}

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

                    <div className="job-metrics job-metrics--followers">
                      <div className="metric-cell">
                        <span>Scraped Followers</span>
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
                      <div className="metric-cell">
                        <span>Reused Profiles</span>
                        <strong>{selectedJobMetrics.reused}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Already Had</span>
                        <strong>{selectedJobMetrics.alreadyHad}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Enrichment Failed</span>
                        <strong>{selectedJobMetrics.failed}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Skipped</span>
                        <strong>{selectedJobMetrics.skipped}</strong>
                      </div>
                      <div className="metric-cell">
                        <span>Saved to DB</span>
                        <strong>{selectedJobMetrics.saved}</strong>
                      </div>
                    </div>

                    <div className="lead-table-shell">
                      <div className="lead-table__topbar">
                        <strong>Followers</strong>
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
                                <th>Follower</th>
                                <th>Job Title</th>
                                <th>Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {displayedLeads.map((lead) => (
                                <tr
                                  className={`lead-row lead-row--${lead.status || "success"}`}
                                  key={leadKey(lead)}
                                >
                                  <td>
                                    <div className="lead-cell">
                                      {lead.imageUrl ? (
                                        <img
                                          alt={lead.fullName || "Follower"}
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
                                    <span
                                      className={`status-badge status-badge--${lead.status || "success"}`}
                                    >
                                      {leadStatusLabel(lead.status)}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="empty-state empty-state--compact">
                          <strong>{loadingJobLeads ? "Loading followers" : "No followers yet"}</strong>
                          <p>
                            {loadingJobLeads
                              ? "Pulling saved rows and current enrichment progress."
                              : "Follower rows will appear here once the job loads or enriches them."}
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
                    <p>Select a job from the history rail to inspect its progress and followers.</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="empty-state">
              <strong>No follower jobs yet</strong>
              <p>Queue the first follower job to start tracking runs here.</p>
            </div>
          )}
        </section>
      </div>

      {chunkPlanOpen && selectedJob && selectedChunks.length ? (
        <div
          className="chunk-plan-modal"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setChunkPlanOpen(false);
            }
          }}
        >
          <section
            aria-describedby="chunk-plan-description"
            aria-labelledby="chunk-plan-title"
            aria-modal="true"
            className="chunk-plan-dialog"
            ref={chunkPlanDialogRef}
            role="dialog"
          >
            <header className="chunk-plan-dialog__header">
              <div>
                <p className="eyebrow">Verified Sales Navigator plan</p>
                <h2 id="chunk-plan-title">How {selectedJob.companyName} is chunked</h2>
                <p id="chunk-plan-description">
                  One source search becomes a checked set of smaller, sequential HeyReach jobs.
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
                <div>
                  <span>Original results</span>
                  <strong>{formatCount(selectedChunkPlan.rootTotal)}</strong>
                </div>
                <div>
                  <span>Verified links</span>
                  <strong>{selectedChunks.length}</strong>
                </div>
                <div>
                  <span>Per-link ceiling</span>
                  <strong>{formatCount(selectedChunkPlan.chunkLimit)}</strong>
                </div>
                <div>
                  <span>Completed</span>
                  <strong>
                    {completedChunkLists.length}/{selectedChunks.length}
                  </strong>
                </div>
              </div>

              <section className="chunk-plan-section">
                <div className="chunk-plan-section__heading">
                  <div>
                    <span className="chunk-plan-section__kicker">Execution model</span>
                    <h3>What happens, in order</h3>
                  </div>
                  <span className="chunk-plan-safety-pill">
                    {MIN_CHUNK_COOLDOWN_MINUTES} min minimum gap
                  </span>
                </div>

                <ol className="chunk-plan-steps">
                  <li>
                    <span>01</span>
                    <div>
                      <strong>Open and inspect the source search</strong>
                      <p>
                        The selected GoLogin session opens Sales Navigator and confirms the
                        original result count and available filter facets.
                      </p>
                    </div>
                  </li>
                  <li>
                    <span>02</span>
                    <div>
                      <strong>Split without overlapping coverage</strong>
                      <p>
                        Industry, headquarters, region, and other available facets are combined
                        into include/exclude branches until each branch fits the limit.
                      </p>
                    </div>
                  </li>
                  <li>
                    <span>03</span>
                    <div>
                      <strong>Verify every generated link</strong>
                      <p>
                        Each link is queried and counted before use. Oversized branches are split
                        again; the final link set is stored on this execution.
                      </p>
                    </div>
                  </li>
                  <li>
                    <span>04</span>
                    <div>
                      <strong>Run chunks sequentially</strong>
                      <p>
                        HeyReach receives one link at a time. The worker waits for its list to
                        settle and records the list ID and captured count.
                      </p>
                    </div>
                  </li>
                  <li>
                    <span>05</span>
                    <div>
                      <strong>Cool down before the next request</strong>
                      <p>
                        After a chunk settles, the next chunk—or a retry—cannot start for at
                        least {MIN_CHUNK_COOLDOWN_MINUTES} minutes. Stop remains available during
                        the countdown.
                      </p>
                    </div>
                  </li>
                  <li>
                    <span>06</span>
                    <div>
                      <strong>Merge, deduplicate, and save</strong>
                      <p>
                        When every chunk finishes, all HeyReach lists are fetched, merged by
                        LinkedIn identity, enriched when enabled, and saved to Supabase.
                      </p>
                    </div>
                  </li>
                </ol>
              </section>

              <section className="chunk-plan-section">
                <div className="chunk-plan-section__heading">
                  <div>
                    <span className="chunk-plan-section__kicker">Created link set</span>
                    <h3>{selectedChunks.length} verified Sales Navigator links</h3>
                  </div>
                  <button
                    className="ui-button ui-button--secondary"
                    onClick={handleCopyChunkLinks}
                    type="button"
                  >
                    {chunkLinksCopied ? "Copied" : "Copy all links"}
                  </button>
                </div>

                {chunkCooldownRemaining ? (
                  <div className="chunk-cooldown-banner" role="status">
                    <strong>Cooldown in progress</strong>
                    <span>
                      Chunk {chunkCooldown.beforeChunkNumber} begins in {chunkCooldownRemaining}
                    </span>
                  </div>
                ) : !chunkCooldown ? (
                  <div className="chunk-cooldown-banner chunk-cooldown-banner--notice">
                    <strong>No cooldown checkpoint is recorded for this execution</strong>
                    <span>
                      The {MIN_CHUNK_COOLDOWN_MINUTES}-minute rule applies when future chunks run
                      on the updated worker.
                    </span>
                  </div>
                ) : null}

                <div className="chunk-link-list" role="list">
                  {selectedChunks.map((chunk, index) => {
                    const runStatus = chunkRunStatus(
                      selectedJob,
                      index,
                      completedChunkIndexes,
                    );
                    const completedList = completedChunkLists.find(
                      (item) => Number(item?.chunkIndex) === index,
                    );

                    return (
                      <article className="chunk-link-row" key={`${chunk.chunk || index}-${chunk.url}`} role="listitem">
                        <span className="chunk-link-row__number">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <div className="chunk-link-row__copy">
                          <div className="chunk-link-row__top">
                            <strong>Chunk {index + 1}</strong>
                            <span className={`chunk-status chunk-status--${runStatus}`}>
                              {runStatus}
                            </span>
                          </div>
                          <p>{formatChunkLogic(chunk.logic)}</p>
                          <span>
                            {formatCount(chunk.total)} expected
                            {completedList?.leadCount !== undefined
                              ? ` · ${formatCount(completedList.leadCount)} captured`
                              : ""}
                            {completedList?.listId ? ` · List ${completedList.listId}` : ""}
                          </span>
                        </div>
                        <a
                          className="chunk-link-row__link"
                          href={chunk.url}
                          rel="noreferrer"
                          target="_blank"
                        >
                          Open link
                        </a>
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
              <button
                className="ui-button ui-button--primary"
                onClick={() => setChunkPlanOpen(false)}
                type="button"
              >
                Done
              </button>
            </footer>
          </section>
        </div>
      ) : null}
    </main>
  );
}
