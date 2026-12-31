const state = {
  accounts: [],
  products: [],
  currentJobId: null,
  pollTimer: null,
  leads: [],
  step: "setup",
};

const elements = {
  scrapeForm: document.getElementById("scrapeForm"),
  reloadAccountsButton: document.getElementById("reloadAccountsButton"),
  newScrapeButton: document.getElementById("newScrapeButton"),
  senderChoice: document.getElementById("senderChoice"),
  productSearch: document.getElementById("productSearch"),
  productsList: document.getElementById("productsList"),
  productId: document.getElementById("productId"),
  selectedProductId: document.getElementById("selectedProductId"),
  selectedPeeranalystLink: document.getElementById("selectedPeeranalystLink"),
  validAccountsCount: document.getElementById("validAccountsCount"),
  formMessage: document.getElementById("formMessage"),
  submitButton: document.getElementById("submitButton"),
  phaseBadge: document.getElementById("phaseBadge"),
  progressBar: document.getElementById("progressBar"),
  progressFill: document.getElementById("progressFill"),
  progressLabel: document.getElementById("progressLabel"),
  statLeadCount: document.getElementById("statLeadCount"),
  resultsBody: document.getElementById("resultsBody"),
  resultsCount: document.getElementById("resultsCount"),
  stepSetup: document.getElementById("stepSetup"),
  stepProgress: document.getElementById("stepProgress"),
  stepResults: document.getElementById("stepResults"),
  stepIndicatorSetup: document.getElementById("stepIndicatorSetup"),
  stepIndicatorProgress: document.getElementById("stepIndicatorProgress"),
  stepIndicatorResults: document.getElementById("stepIndicatorResults"),
};

function setMessage(message, tone = "neutral") {
  const colors = {
    neutral: "#64748b",
    error: "#b91c1c",
    success: "#166534",
  };
  elements.formMessage.textContent = message;
  elements.formMessage.style.color = colors[tone] || colors.neutral;
}

function setStep(step) {
  state.step = step;

  const panels = [
    ["setup", elements.stepSetup, elements.stepIndicatorSetup],
    ["progress", elements.stepProgress, elements.stepIndicatorProgress],
    ["results", elements.stepResults, elements.stepIndicatorResults],
  ];

  panels.forEach(([name, panel, indicator], index) => {
    const stepOrder = ["setup", "progress", "results"];
    const currentIndex = stepOrder.indexOf(step);
    const panelIndex = stepOrder.indexOf(name);

    panel.classList.toggle("is-active", name === step);
    panel.setAttribute("aria-hidden", name === step ? "false" : "true");

    indicator.classList.remove("is-active", "is-complete");
    if (panelIndex < currentIndex) {
      indicator.classList.add("is-complete");
    } else if (panelIndex === currentIndex) {
      indicator.classList.add("is-active");
    }
  });
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  if (response.status === 401) {
    window.location.href = "/login";
    throw new Error("Unauthorized");
  }
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

function renderAccounts() {
  elements.senderChoice.innerHTML = "";

  const randomOption = document.createElement("option");
  randomOption.value = "random";
  randomOption.textContent = "Random valid sender";
  elements.senderChoice.appendChild(randomOption);

  state.accounts.forEach((account) => {
    const option = document.createElement("option");
    option.value = String(account.id);
    option.textContent = `${account.fullName} · ${account.emailAddress || "No email"}`;
    elements.senderChoice.appendChild(option);
  });

  elements.validAccountsCount.textContent = String(state.accounts.length);
}

async function loadAccounts() {
  setMessage("Loading senders...");
  const data = await fetchJson("/api/accounts");
  state.accounts = data.items || [];
  renderAccounts();
  setMessage(
    state.accounts.length
      ? `${state.accounts.length} valid senders ready.`
      : "No valid Sales Navigator senders were returned.",
    state.accounts.length ? "success" : "error",
  );
}

function renderProducts() {
  elements.productsList.innerHTML = "";
  state.products.forEach((product) => {
    const option = document.createElement("option");
    option.value = product.productName || "";
    option.label = `#${product.productId || ""}`;
    elements.productsList.appendChild(option);
  });
}

function syncSelectedProduct() {
  const value = elements.productSearch.value.trim().toLowerCase();
  const product = state.products.find(
    (item) => (item.productName || "").trim().toLowerCase() === value,
  );

  if (!product) {
    elements.productId.value = "";
    elements.selectedProductId.textContent = "-";
    elements.selectedPeeranalystLink.textContent = "-";
    elements.selectedPeeranalystLink.href = "#";
    return null;
  }

  elements.productId.value = String(product.productId);
  elements.selectedProductId.textContent = String(product.productId);
  elements.selectedPeeranalystLink.textContent = product.peeranalystLink || "-";
  elements.selectedPeeranalystLink.href = product.peeranalystLink || "#";
  return product;
}

async function loadProducts() {
  const data = await fetchJson("/api/products");
  state.products = data.items || [];
  renderProducts();
  syncSelectedProduct();
}

function setPhaseBadge(phase, status) {
  if (status === "completed") {
    elements.phaseBadge.textContent = "Complete";
    return;
  }
  if (status === "failed") {
    elements.phaseBadge.textContent = "Failed";
    return;
  }
  elements.phaseBadge.textContent = (phase || "running").replaceAll("-", " ");
}

function renderLeads() {
  elements.resultsBody.innerHTML = "";
  elements.resultsCount.textContent = `${state.leads.length} leads`;

  if (!state.leads.length) {
    elements.resultsBody.innerHTML =
      '<tr class="empty-row"><td colspan="3">No leads returned for this scrape.</td></tr>';
    return;
  }

  state.leads.forEach((lead) => {
    const row = document.createElement("tr");
    const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || "Unknown";
    row.innerHTML = `
      <td>${escapeHtml(fullName)}</td>
      <td>${escapeHtml(lead.companyName || "-")}</td>
      <td>${escapeHtml(lead.location || "-")}</td>
    `;
    elements.resultsBody.appendChild(row);
  });
}

function resetProgressView() {
  elements.phaseBadge.textContent = "Idle";
  elements.progressBar.dataset.state = "idle";
  elements.progressFill.style.width = "0%";
  elements.progressLabel.textContent = "Waiting for a scrape run.";
  elements.statLeadCount.textContent = "0";
}

function renderJob(job) {
  const percent = Number(job.progressPercent || 0);
  const isRunning = job.status === "running" || job.status === "queued";
  const leadCount = job.stats?.currentLeadCount ?? job.result?.leadCount ?? 0;

  setPhaseBadge(job.phase || "idle", job.status || "idle");
  elements.progressBar.dataset.state =
    job.status === "completed"
      ? "completed"
      : job.status === "failed"
        ? "failed"
        : isRunning
          ? "running"
          : "idle";
  elements.progressFill.style.width = isRunning ? "" : `${percent}%`;
  elements.statLeadCount.textContent = String(leadCount);

  if (job.status === "failed") {
    elements.progressLabel.textContent = job.error?.message || "Scrape failed.";
    return;
  }

  if (job.status === "completed") {
    elements.progressLabel.textContent = "Scrape complete. Final leads loaded.";
    state.leads = job.result?.items || [];
    renderLeads();
    setStep("results");
    return;
  }

  if (job.phase === "waiting-for-leads") {
    elements.progressLabel.textContent = `Still collecting leads. Current running total: ${leadCount}.`;
    return;
  }

  elements.progressLabel.textContent = `Current phase: ${(job.phase || "running").replaceAll("-", " ")}.`;
}

async function pollJob(jobId) {
  const job = await fetchJson(`/api/jobs/${jobId}`);
  renderJob(job);

  if (job.status === "completed") {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
    elements.submitButton.disabled = false;
    const saved = job.result?.savedToSupabase?.insertedCount || 0;
    setMessage(
      `Scrape complete. Loaded ${job.result?.leadCount || 0} leads and saved ${saved} rows to Supabase.`,
      "success",
    );
  } else if (job.status === "failed") {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
    elements.submitButton.disabled = false;
    setMessage(job.error?.message || "Scrape failed.", "error");
  }
}

async function handleSubmit(event) {
  event.preventDefault();
  const formData = new FormData(elements.scrapeForm);

  const payload = {
    searchUrl: String(formData.get("searchUrl") || "").trim(),
    productId: String(formData.get("productId") || "").trim(),
    senderChoice: String(formData.get("senderChoice") || "random").trim(),
  };

  if (!payload.searchUrl || !payload.productId) {
    setMessage("Search URL and a valid product selection are required.", "error");
    return;
  }

  elements.submitButton.disabled = true;
  state.leads = [];
  renderLeads();
  resetProgressView();
  setStep("progress");
  setMessage("Starting scrape job...");

  try {
    const data = await fetchJson("/api/scrape", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    state.currentJobId = data.jobId;
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
    }

    await pollJob(state.currentJobId);
    state.pollTimer = setInterval(() => {
      pollJob(state.currentJobId).catch((error) => {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        elements.submitButton.disabled = false;
        setMessage(error.message, "error");
      });
    }, 2000);
  } catch (error) {
    elements.submitButton.disabled = false;
    setStep("setup");
    setMessage(error.message, "error");
  }
}

function handleNewScrape() {
  state.currentJobId = null;
  state.leads = [];
  renderLeads();
  resetProgressView();
  elements.submitButton.disabled = false;
  setStep("setup");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

elements.scrapeForm.addEventListener("submit", handleSubmit);
elements.reloadAccountsButton.addEventListener("click", () => {
  loadAccounts().catch((error) => setMessage(error.message, "error"));
});
elements.newScrapeButton.addEventListener("click", handleNewScrape);
elements.productSearch.addEventListener("input", syncSelectedProduct);
elements.productSearch.addEventListener("change", syncSelectedProduct);

renderLeads();
resetProgressView();
setStep("setup");

Promise.all([loadAccounts(), loadProducts()]).catch((error) => setMessage(error.message, "error"));
