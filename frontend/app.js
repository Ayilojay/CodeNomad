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

// --- Indexed live markets (#393) -----------------------------------------
// Markets are loaded from the indexer/read API with explicit ledger freshness
// metadata. Fixture values are never presented as live chain state: every
// loading, empty, stale, partial and dependency-error state is surfaced
// explicitly with a recovery action.

const MARKET_STATES = {
  loading: "loading",
  ready: "ready",
  empty: "empty",
  stale: "stale",
  partial: "partial",
  error: "error"
};

const MARKET_PAGE_SIZE = 10;
const MARKET_STALE_LEDGER_THRESHOLD = 100;

const marketView = {
  state: MARKET_STATES.loading,
  markets: [],
  ledger: null,
  latestLedger: null,
  page: 1,
  sortKey: "id",
  sortDir: "asc",
  message: "",
  partialErrors: []
};

function setMarketState(state, message) {
  marketView.state = state;
  marketView.message = message || "";
  renderMarkets();
}

function normalizeMarket(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = raw.id ?? raw.market_id ?? raw.marketId;
  if (id === undefined || id === null || id === "") return null;
  const status = String(raw.status ?? raw.state ?? "unknown").toLowerCase();
  return {
    id: String(id),
    question: raw.question ?? raw.title ?? null,
    status,
    resolved: status === "resolved" || status === "void" || status === "voided",
    voided: status === "void" || status === "voided",
    volume: raw.volume ?? raw.total_volume ?? null,
    liquidity: raw.liquidity ?? null,
    closeTime: raw.close_time ?? raw.closeTime ?? null,
    ledger: raw.ledger ?? raw.ledger_sequence ?? null
  };
}

function compareMarkets(a, b, key, dir) {
  const av = a[key];
  const bv = b[key];
  const aMissing = av === null || av === undefined || av === "";
  const bMissing = bv === null || bv === undefined || bv === "";
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  let result;
  if (typeof av === "number" && typeof bv === "number") {
    result = av - bv;
  } else {
    result = String(av).localeCompare(String(bv));
  }
  return dir === "desc" ? -result : result;
}

function getSortedMarkets() {
  const sorted = [...marketView.markets];
  sorted.sort((a, b) => compareMarkets(a, b, marketView.sortKey, marketView.sortDir));
  return sorted;
}

function getPagedMarkets() {
  const sorted = getSortedMarkets();
  const totalPages = Math.max(1, Math.ceil(sorted.length / MARKET_PAGE_SIZE));
  const page = Math.min(Math.max(1, marketView.page), totalPages);
  marketView.page = page;
  const start = (page - 1) * MARKET_PAGE_SIZE;
  return {
    items: sorted.slice(start, start + MARKET_PAGE_SIZE),
    total: sorted.length,
    page,
    totalPages
  };
}

function formatMarketValue(value) {
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

function renderMarketFreshness(container) {
  container.textContent = "";
  const ledger = marketView.ledger;
  const latest = marketView.latestLedger;
  const freshness = document.createElement("p");
  freshness.className = "market-freshness";
  freshness.dataset.state = marketView.state;
  if (ledger === null || ledger === undefined) {
    freshness.textContent = "Ledger freshness unavailable.";
  } else if (latest !== null && latest !== undefined) {
    const lag = Math.max(0, Number(latest) - Number(ledger));
    freshness.textContent = `Indexed at ledger ${ledger} (latest ${latest}, lag ${lag}).`;
  } else {
    freshness.textContent = `Indexed at ledger ${ledger}.`;
  }
  container.appendChild(freshness);
}

function renderMarkets() {
  const root = document.querySelector("#markets");
  if (!root) return;
  const status = root.querySelector("#markets-status");
  const freshnessEl = root.querySelector("#markets-freshness");
  const body = root.querySelector("#markets-body");
  const retry = root.querySelector("#markets-retry");
  const pager = root.querySelector("#markets-pager");
  if (!status || !body) return;

  status.dataset.state = marketView.state;
  status.textContent = marketView.message;
  if (freshnessEl) renderMarketFreshness(freshnessEl);
  if (retry) retry.hidden = marketView.state !== MARKET_STATES.error && marketView.state !== MARKET_STATES.stale;
  body.textContent = "";

  if (marketView.state === MARKET_STATES.loading) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "Loading indexed markets…";
    row.appendChild(cell);
    body.appendChild(row);
    if (pager) pager.textContent = "";
    return;
  }

  if (marketView.state === MARKET_STATES.empty || marketView.markets.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = marketView.message || "No indexed markets available.";
    row.appendChild(cell);
    body.appendChild(row);
    if (pager) pager.textContent = "";
    return;
  }

  const { items, total, page, totalPages } = getPagedMarkets();
  items.forEach((market) => {
    const row = document.createElement("tr");
    row.dataset.marketId = market.id;
    row.dataset.status = market.status;
    const cells = [
      market.id,
      formatMarketValue(market.question),
      market.status,
      formatMarketValue(market.volume),
      formatMarketValue(market.ledger)
    ];
    cells.forEach((value) => {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.appendChild(cell);
    });
    body.appendChild(row);
  });

  if (pager) {
    pager.textContent = `Showing ${items.length} of ${total} markets — page ${page} of ${totalPages}`;
  }
}

async function loadMarkets() {
  setMarketState(MARKET_STATES.loading, "Loading indexed markets…");
  marketView.partialErrors = [];
  try {
    const response = await fetch(`${apiBase}/markets?limit=${MARKET_PAGE_SIZE * 5}`, {
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const rawMarkets = Array.isArray(payload) ? payload : payload.markets;
    if (!Array.isArray(rawMarkets)) throw new Error("Malformed markets payload");

    const normalized = rawMarkets.map(normalizeMarket).filter(Boolean);
    marketView.markets = normalized;
    marketView.ledger = payload.ledger ?? payload.ledger_sequence ?? null;
    marketView.latestLedger = payload.latest_ledger ?? payload.latestLedger ?? null;
    marketView.page = 1;

    if (normalized.length === 0) {
      setMarketState(MARKET_STATES.empty, "No indexed markets available yet.");
      return;
    }

    const lag =
      marketView.ledger !== null && marketView.latestLedger !== null
        ? Number(marketView.latestLedger) - Number(marketView.ledger)
        : 0;
    if (lag > MARKET_STALE_LEDGER_THRESHOLD) {
      setMarketState(MARKET_STATES.stale, `Indexer is stale by ${lag} ledgers. Retry to refresh.`);
      return;
    }

    if (payload.partial || (Array.isArray(payload.errors) && payload.errors.length > 0)) {
      marketView.partialErrors = payload.errors || [];
      setMarketState(MARKET_STATES.partial, "Some market data could not be loaded.");
      return;
    }

    setMarketState(MARKET_STATES.ready, `Loaded ${normalized.length} indexed markets.`);
  } catch (error) {
    marketView.markets = [];
    marketView.ledger = null;
    marketView.latestLedger = null;
    setMarketState(MARKET_STATES.error, `Unable to load markets: ${error.message}. Retry.`);
  }
}

function initMarkets() {
  const root = document.querySelector("#markets");
  if (!root) return;
  const retry = root.querySelector("#markets-retry");
  if (retry) retry.addEventListener("click", loadMarkets);
  root.querySelectorAll("[data-sort-key]").forEach((header) => {
    header.addEventListener("click", () => {
      const key = header.dataset.sortKey;
      if (marketView.sortKey === key) {
        marketView.sortDir = marketView.sortDir === "asc" ? "desc" : "asc";
      } else {
        marketView.sortKey = key;
        marketView.sortDir = "asc";
      }
      renderMarkets();
    });
  });
  loadMarkets();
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
  if (verificationEl) renderVerification(verificationEl, traceViewer.verification);
  if (retry) retry.hidden = traceViewer.state !== TRACE_STATES.error && traceViewer.state !== TRACE_STATES.unavailable;
  if (exportBtn) exportBtn.disabled = traceViewer.state !== TRACE_STATES.verified;
}

// --- Boot ----------------------------------------------------------------
updateClock();
setInterval(updateClock, 1000);
checkApi();
setInterval(checkApi, 15000);
initMarkets();
