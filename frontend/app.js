// Validated deployment manifests keyed by network. Contract/RPC configuration is
// loaded from here instead of being hardcoded, so each network resolves its own
// addresses and endpoints. Unknown networks have no manifest and are blocked.
const DEPLOYMENT_MANIFESTS = {
  local: {
    network: "local",
    explorer: "https://stellar.expert/explorer/testnet/contract/",
    rpcUrl: "http://localhost:8000/soroban/rpc",
    contracts: {
      market_core: "CC4MMHWZ6ZRYAOQRR42KIIWNEZNFM4CWQ5Y4NNWTWNRUYH2O7E3SRK2O",
      reasoning_registry: "CAFEED35XICK4OXIEXQDS6KTTBUA2LDNW3EXEUGTNMN54DY5ANETCH6M"
    }
  },
  testnet: {
    network: "testnet",
    explorer: "https://stellar.expert/explorer/testnet/contract/",
    rpcUrl: "https://soroban-testnet.stellar.org",
    contracts: {
      market_core: "CC4MMHWZ6ZRYAOQRR42KIIWNEZNFM4CWQ5Y4NNWTWNRUYH2O7E3SRK2O",
      reasoning_registry: "CAFEED35XICK4OXIEXQDS6KTTBUA2LDNW3EXEUGTNMN54DY5ANETCH6M"
    }
  }
};

const NETWORK_STORAGE_KEY = "oracledeskNetwork";
const apiBase = localStorage.getItem("oracledeskApiUrl") || "http://localhost:3000";
const expectedNetwork = "TESTNET";
const clock = document.querySelector("#clock");
const apiStatus = document.querySelector("#api-status");
const walletButton = document.querySelector("#wallet-button");
const walletStatus = document.querySelector("#wallet-status");

let walletState = { connected: false, publicKey: null, network: null };

// --- Explicit network selection (#107) ---
// Networks are declared explicitly. Only networks with a validated deployment
// manifest may transact; unknown/future networks are selectable but blocked.
const NETWORKS = {
  local: {
    label: "Local",
    explorer: "http://localhost:8000/explorer/contract/",
    manifest: {
      market_core: "CC4MMHWZ6ZRYAOQRR42KIIWNEZNFM4CWQ5Y4NNWTWNRUYH2O7E3SRK2O",
      reasoning_registry: "CAFEED35XICK4OXIEXQDS6KTTBUA2LDNW3EXEUGTNMN54DY5ANETCH6M"
    }
  },
  testnet: {
    label: "Testnet",
    explorer: "https://stellar.expert/explorer/testnet/contract/",
    manifest: {
      market_core: "CC4MMHWZ6ZRYAOQRR42KIIWNEZNFM4CWQ5Y4NNWTWNRUYH2O7E3SRK2O",
      reasoning_registry: "CAFEED35XICK4OXIEXQDS6KTTBUA2LDNW3EXEUGTNMN54DY5ANETCH6M"
    }
  },
  future: {
    label: "Future network",
    explorer: null,
    manifest: null
  }
};

const networkSelect = document.querySelector("#network-select");
const networkStatus = document.querySelector("#network-status");

function isValidManifest(manifest) {
  return Boolean(
    manifest &&
      typeof manifest.market_core === "string" &&
      manifest.market_core.length > 0 &&
      typeof manifest.reasoning_registry === "string" &&
      manifest.reasoning_registry.length > 0
  );
}

function getSelectedNetwork() {
  const key = networkSelect?.value || localStorage.getItem("oracledeskNetwork") || "testnet";
  return { key, config: NETWORKS[key] };
}

function setNetworkStatus(state, message) {
  if (!networkStatus) return;
  networkStatus.dataset.state = state;
  networkStatus.textContent = message;
}

function applyNetwork(key) {
  const config = NETWORKS[key];
  if (!config) {
    setNetworkStatus("failure", `Unknown network "${key}". Transactions blocked.`);
    return;
  }
  localStorage.setItem("oracledeskNetwork", key);
  if (!isValidManifest(config.manifest)) {
    setNetworkStatus("failure", `${config.label}: no validated deployment manifest. Transactions blocked.`);
    return;
  }
  deployment.market_core = config.manifest.market_core;
  deployment.reasoning_registry = config.manifest.reasoning_registry;
  setContractLinks();
  setNetworkStatus("ready", `${config.label}: deployment manifest loaded.`);
}

function updateClock() {
  clock.textContent = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date());
}

function setContractLinks() {
  const { config } = getSelectedNetwork();
  const base = config?.explorer;
  const marketLink = document.querySelector("#market-link");
  const registryLink = document.querySelector("#registry-link");
  if (!base) {
    marketLink.removeAttribute("href");
    registryLink.removeAttribute("href");
    return;
  }
  marketLink.href = base + deployment.market_core;
  registryLink.href = base + deployment.reasoning_registry;
}

function setApiStatus(state) {
  apiStatus.classList.toggle("online", state === "online");
  apiStatus.innerHTML = `<span class="status-dot" aria-hidden="true"></span>${state === "online" ? "Online" : "Offline"}`;
  apiStatus.setAttribute("aria-label", `API status: ${state === "online" ? "online" : "offline"}`);
}

async function checkApi() {
  try {
    const response = await fetch(`${apiBase}/health`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new Error("unhealthy");
    setApiStatus("online");
  } catch {
    setApiStatus("offline");
  }
}

// --- Exposure dashboard (#403) -------------------------------------------
// Renders total treasury exposure, per-market risk, capital breakdown and daily
// usage from the authoritative exposure view. Every value is labelled with its
// valuation assumptions and the source ledger/time so operators can judge
// freshness. Fixtures are never substituted for live data: loading, empty,
// stale, partial and dependency-error states are each surfaced explicitly.

const EXPOSURE_STATES = {
  loading: "loading",
  ready: "ready",
  empty: "empty",
  stale: "stale",
  partial: "partial",
  error: "error"
};

const EXPOSURE_STALE_MS = 5 * 60 * 1000;
const EXPOSURE_PAGE_SIZE = 10;

const exposureDashboard = {
  state: EXPOSURE_STATES.loading,
  data: null,
  message: "",
  sortKey: "market_id",
  sortDir: "asc",
  page: 1
};

function formatExposureAmount(value, asset) {
  if (value === undefined || value === null || value === "") return "—";
  const num = Number(value);
  if (!Number.isFinite(num)) return "—";
  return `${num.toLocaleString(undefined, { maximumFractionDigits: 2 })}${asset ? ` ${asset}` : ""}`;
}

function formatLedgerTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function isExposureStale(data) {
  if (!data || !data.ledger_time) return true;
  const ts = new Date(data.ledger_time).getTime();
  if (Number.isNaN(ts)) return true;
  return Date.now() - ts > EXPOSURE_STALE_MS;
}

function sortExposureMarkets(markets) {
  const { sortKey, sortDir } = exposureDashboard;
  const dir = sortDir === "desc" ? -1 : 1;
  return [...markets].sort((a, b) => {
    const av = a?.[sortKey];
    const bv = b?.[sortKey];
    if (av === undefined || av === null) return 1;
    if (bv === undefined || bv === null) return -1;
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });
}

function renderExposureMarkets(container, markets) {
  container.textContent = "";
  if (!markets || markets.length === 0) {
    const empty = document.createElement("p");
    empty.className = "exposure-empty";
    empty.textContent = "No markets reported in the exposure view.";
    container.appendChild(empty);
    return;
  }
  const sorted = sortExposureMarkets(markets);
  const totalPages = Math.max(1, Math.ceil(sorted.length / EXPOSURE_PAGE_SIZE));
  exposureDashboard.page = Math.min(Math.max(1, exposureDashboard.page), totalPages);
  const start = (exposureDashboard.page - 1) * EXPOSURE_PAGE_SIZE;
  const pageRows = sorted.slice(start, start + EXPOSURE_PAGE_SIZE);

  const table = document.createElement("table");
  table.className = "exposure-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  [
    ["market_id", "Market"],
    ["risk", "Risk"],
    ["exposure", "Exposure"],
    ["status", "Status"]
  ].forEach(([key, label]) => {
    const th = document.createElement("th");
    th.scope = "col";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "exposure-sort";
    btn.textContent = label;
    btn.setAttribute("aria-sort", exposureDashboard.sortKey === key ? (exposureDashboard.sortDir === "asc" ? "ascending" : "descending") : "none");
    btn.addEventListener("click", () => {
      if (exposureDashboard.sortKey === key) {
        exposureDashboard.sortDir = exposureDashboard.sortDir === "asc" ? "desc" : "asc";
      } else {
        exposureDashboard.sortKey = key;
        exposureDashboard.sortDir = "asc";
      }
      exposureDashboard.page = 1;
      renderExposureDashboard();
    });
    th.appendChild(btn);
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  pageRows.forEach((market) => {
    const tr = document.createElement("tr");
    const cells = [
      market.market_id ?? "—",
      market.risk ?? "—",
      formatExposureAmount(market.exposure, market.asset),
      market.status ?? "—"
    ];
    cells.forEach((value) => {
      const td = document.createElement("td");
      td.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  container.appendChild(table);

  if (totalPages > 1) {
    const nav = document.createElement("nav");
    nav.className = "exposure-pagination";
    nav.setAttribute("aria-label", "Exposure pagination");
    const prev = document.createElement("button");
    prev.type = "button";
    prev.textContent = "Previous";
    prev.disabled = exposureDashboard.page <= 1;
    prev.addEventListener("click", () => {
      exposureDashboard.page -= 1;
      renderExposureDashboard();
    });
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "Next";
    next.disabled = exposureDashboard.page >= totalPages;
    next.addEventListener("click", () => {
      exposureDashboard.page += 1;
      renderExposureDashboard();
    });
    const label = document.createElement("span");
    label.textContent = `Page ${exposureDashboard.page} of ${totalPages}`;
    nav.appendChild(prev);
    nav.appendChild(label);
    nav.appendChild(next);
    container.appendChild(nav);
  }
}

function renderExposureDashboard() {
  const root = document.querySelector("#exposure-dashboard");
  if (!root) return;
  const status = root.querySelector("#exposure-status");
  const freshness = root.querySelector("#exposure-freshness");
  const assumptions = root.querySelector("#exposure-assumptions");
  const totals = root.querySelector("#exposure-totals");
  const marketsEl = root.querySelector("#exposure-markets");
  const retry = root.querySelector("#exposure-retry");
  if (!status) return;

  status.dataset.state = exposureDashboard.state;
  status.textContent = exposureDashboard.message;
  if (retry) retry.hidden = exposureDashboard.state !== EXPOSURE_STATES.error;

  const data = exposureDashboard.data;
  if (freshness) {
    freshness.textContent = data
      ? `Source ledger ${data.ledger ?? "—"} · ${formatLedgerTime(data.ledger_time)}`
      : "No ledger data available.";
  }
  if (assumptions) {
    assumptions.textContent = data?.valuation_assumptions
      ? `Valuation assumptions: ${data.valuation_assumptions}`
      : "Valuation assumptions: not provided by source.";
  }
  if (totals) {
    totals.textContent = "";
    if (data) {
      const items = [
        ["Total treasury exposure", formatExposureAmount(data.total_exposure, data.asset)],
        ["Capital breakdown", data.capital_breakdown ?? "—"],
        ["Daily usage", data.daily_usage ?? "—"]
      ];
      items.forEach(([label, value]) => {
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
        totals.appendChild(dt);
        totals.appendChild(dd);
      });
    }
  }
  if (marketsEl) renderExposureMarkets(marketsEl, data?.markets);
}

async function loadExposureDashboard() {
  exposureDashboard.state = EXPOSURE_STATES.loading;
  exposureDashboard.message = "Loading exposure data…";
  renderExposureDashboard();
  try {
    const response = await fetch(`${apiBase}/exposure`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== "object") throw new Error("invalid payload");
    exposureDashboard.data = data;
    if (!data.markets || data.markets.length === 0) {
      exposureDashboard.state = EXPOSURE_STATES.empty;
      exposureDashboard.message = "No exposure data reported yet.";
    } else if (isExposureStale(data)) {
      exposureDashboard.state = EXPOSURE_STATES.stale;
      exposureDashboard.message = "Exposure data is stale; ledger freshness could not be confirmed.";
    } else if (data.partial) {
      exposureDashboard.state = EXPOSURE_STATES.partial;
      exposureDashboard.message = "Partial exposure data: some markets are missing optional fields.";
    } else {
      exposureDashboard.state = EXPOSURE_STATES.ready;
      exposureDashboard.message = "Exposure data verified.";
    }
  } catch (error) {
    exposureDashboard.data = null;
    exposureDashboard.state = EXPOSURE_STATES.error;
    exposureDashboard.message = `Unable to load exposure data: ${error.message}. Retry or check the API/indexer.`;
  }
  renderExposureDashboard();
}

// --- Paid trace viewer ---------------------------------------------------
// Trace content is only rendered after the x402 payment completes AND the
// returned payload passes hash/signature verification. Each failure mode is
// surfaced as its own explicit state; we never fall back to sample data.

const TRACE_STATES = {
  idle: "idle",
  payment_required: "payment_required",
  verifying: "verifying",
  verified: "verified",
  invalid: "invalid",
  unavailable: "unavailable",
  retrying: "retrying",
  error: "error"
};

const traceViewer = {
  state: TRACE_STATES.idle,
  traceId: null,
  content: null,
  provenance: null,
  verification: null,
  message: "",
  attempts: 0
};

function setTraceState(state, message) {
  traceViewer.state = state;
  traceViewer.message = message || "";
  renderTraceViewer();
}

// Provenance fields we surface. These are descriptive metadata only; a valid
// signature proves integrity/authenticity of the payload, NOT that the
// strategy is economically sound.
const PROVENANCE_FIELDS = [
  ["registry", "Registry"],
  ["agent", "Agent"],
  ["key_identity", "Key identity"],
  ["hash", "Hash"],
  ["schema_version", "Schema version"]
];

function renderProvenance(container, provenance) {
  container.textContent = "";
  if (!provenance) return;
  const dl = document.createElement("dl");
  dl.className = "trace-provenance";
  PROVENANCE_FIELDS.forEach(([key, label]) => {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    const value = provenance[key];
    dd.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
    dl.appendChild(dt);
    dl.appendChild(dd);
  });
  container.appendChild(dl);
}

function renderVerification(container, verification) {
  container.textContent = "";
  if (!verification) return;
  const badge = document.createElement("span");
  badge.className = "trace-verification";
  badge.dataset.result = verification.result;
  badge.textContent = verification.result === "verified" ? "Signature verified" : "Signature verification failed";
  container.appendChild(badge);
  const note = document.createElement("p");
  note.className = "trace-verification-note";
  note.textContent = "A valid signature proves payload integrity and signer identity only; it does not imply the strategy is economically sound.";
  container.appendChild(note);
}

function renderTraceViewer() {
  const root = document.querySelector("#trace-viewer");
  if (!root) return;
  const status = root.querySelector("#trace-status");
  const body = root.querySelector("#trace-body");
  const retry = root.querySelector("#trace-retry");
  const provenanceEl = root.querySelector("#trace-provenance");
  const verificationEl = root.querySelector("#trace-verification");
  const exportBtn = root.querySelector("#trace-export");
  if (!status || !body) return;

  status.dataset.state = traceViewer.state;
  status.textContent = traceViewer.message;
  body.textContent = "";
  if (provenanceEl) renderProvenance(provenanceEl, traceViewer.provenance);
  if (verificationEl) renderVerific