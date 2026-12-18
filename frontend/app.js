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

// --- Market price history & TWAP (#404) ----------------------------------
// Plots verified spot and TWAP observations from the indexer. On-chain
// observations are drawn as solid points; client-side interpolation between
// them is drawn as a dashed segment and clearly labelled. Missing history is
// never fabricated: gaps stay gaps and stale/unsupported states are explicit.

const PRICE_STATES = {
  loading: "loading",
  ready: "ready",
  empty: "empty",
  stale: "stale",
  partial: "partial",
  error: "error"
};

const PRICE_STALE_MS = 5 * 60 * 1000;
const PRICE_WINDOWS = [
  { key: "1h", label: "1h", ms: 60 * 60 * 1000 },
  { key: "24h", label: "24h", ms: 24 * 60 * 60 * 1000 },
  { key: "7d", label: "7d", ms: 7 * 24 * 60 * 60 * 1000 }
];

const priceHistory = {
  state: PRICE_STATES.loading,
  marketId: null,
  windowKey: "24h",
  data: null,
  message: ""
};

function formatPrice(value, unit) {
  if (value === undefined || value === null || value === "") return "—";
  const num = Number(value);
  if (!Number.isFinite(num)) return "—";
  return `${num.toLocaleString(undefined, { maximumFractionDigits: 4 })}${unit ? ` ${unit}` : ""}`;
}

function isPriceStale(data) {
  if (!data || !data.ledger_time) return true;
  const ts = new Date(data.ledger_time).getTime();
  if (Number.isNaN(ts)) return true;
  return Date.now() - ts > PRICE_STALE_MS;
}

function normalizeObservations(observations) {
  if (!Array.isArray(observations)) return [];
  return observations
    .filter((o) => o && o.timestamp && Number.isFinite(Number(o.price)))
    .map((o) => ({ timestamp: new Date(o.timestamp).getTime(), price: Number(o.price), twap: o.twap === undefined ? null : Number(o.twap) }))
    .filter((o) => Number.isFinite(o.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function renderPriceChart(container, observations, unit) {
  container.textContent = "";
  if (!observations || observations.length === 0) {
    const empty = document.createElement("p");
    empty.className = "price-empty";
    empty.textContent = "No verified price observations in this window.";
    container.appendChild(empty);
    return;
  }
  const width = 640;
  const height = 220;
  const pad = 32;
  const prices = observations.map((o) => o.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = max - min || 1;
  const x = (i) => pad + (i / Math.max(1, observations.length - 1)) * (width - pad * 2);
  const y = (p) => height - pad - ((p - min) / span) * (height - pad * 2);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Spot and TWAP price history, ${observations.length} observations, units ${unit || "price"}`);
  svg.classList.add("price-chart");

  // Client-side interpolation between on-chain observations (dashed, labelled).
  const interp = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  interp.setAttribute("points", observations.map((o, i) => `${x(i)},${y(o.price)}`).join(" "));
  interp.setAttribute("fill", "none");
  interp.setAttribute("stroke", "currentColor");
  interp.setAttribute("stroke-dasharray", "4 4");
  interp.setAttribute("stroke-opacity", "0.5");
  interp.setAttribute("aria-hidden", "true");
  svg.appendChild(interp);

  // On-chain observations (solid points).
  observations.forEach((o, i) => {
    const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    dot.setAttribute("cx", x(i));
    dot.setAttribute("cy", y(o.price));
    dot.setAttribute("r", "3");
    dot.setAttribute("fill", "currentColor");
    svg.appendChild(dot);
  });

  container.appendChild(svg);

  const legend = document.createElement("p");
  legend.className = "price-legend";
  legend.textContent = `Solid points: on-chain observations. Dashed line: client-side interpolation. Units: ${unit || "price"}.`;
  container.appendChild(legend);
}

function renderPriceState(container, state, message) {
  container.textContent = "";
  const note = document.createElement("p");
  note.className = `price-state price-state-${state}`;
  note.setAttribute("role", state === "error" ? "alert" : "status");
  note.textContent = message;
  container.appendChild(note);
}

async function loadPriceHistory(marketId, windowKey) {
  const container = document.querySelector("#price-history");
  if (!container) return;
  priceHistory.marketId = marketId;
  priceHistory.windowKey = windowKey || priceHistory.windowKey;
  priceHistory.state = PRICE_STATES.loading;
  renderPriceState(container, "loading", "Loading verified price history…");

  const win = PRICE_WINDOWS.find((w) => w.key === priceHistory.windowKey) || PRICE_WINDOWS[1];
  const since = new Date(Date.now() - win.ms).toISOString();
  try {
    const response = await fetch(
      `${apiBase}/markets/${encodeURIComponent(marketId)}/price-history?window=${win.key}&since=${encodeURIComponent(since)}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    priceHistory.data = data;

    if (data.unsupported) {
      priceHistory.state = PRICE_STATES.error;
      renderPriceState(container, "error", "Price history is unsupported for this market.");
      return;
    }
    const observations = normalizeObservations(data.observations);
    if (observations.length === 0) {
      priceHistory.state = PRICE_STATES.empty;
      renderPriceState(container, "empty", "No verified price observations in this window.");
      return;
    }
    if (isPriceStale(data)) {
      priceHistory.state = PRICE_STATES.stale;
      renderPriceState(container, "stale", `Price history is stale (last ledger ${formatLedgerTime(data.ledger_time)}).`);
      return;
    }
    if (data.partial) {
      priceHistory.state = PRICE_STATES.partial;
      renderPriceState(container, "partial", "Partial price history: some observations are missing.");
    } else {
      priceHistory.state = PRICE_STATES.ready;
    }
    renderPriceChart(container, observations, data.unit);
  } catch (err) {
    priceHistory.state = PRICE_STATES.error;
    renderPriceState(container, "error", `Unable to load price history: ${err.message}. Retry when the indexer is available.`);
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
    btn.textContent = label;
    btn.addEventListener("click", () => {
      if (exposureDashboard.sortKey === key) {
        exposureDashboard.sortDir = exposureDashboard.sortDir === "asc" ? "desc" : "asc";
      } else {
        exposureDashboard.sortKey = key;
        exposureDashboard.sortDir = "asc";
      }
      renderExposureMarkets(container, markets);
    });
    th.appendChild(btn);
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  pageRows.forEach((m) => {
    const tr = document.createElement("tr");
    const cells = [
      m.market_id ?? "—",
      formatExposureAmount(m.risk),
      formatExposureAmount(m.exposure, m.asset),
      m.status ?? "—"
    ];
    cells.forEach((value) => {
      const td = document.createElement("td");
      td.textContent = String(value);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  container.appendChild(table);

  const pager = document.createElement("div");
  pager.className = "exposure-pager";
  pager.setAttribute("role", "navigation");
  pager.setAttribute("aria-label", "Exposure pagination");
  const prev = document.createElement("button");
  prev.type = "button";
  prev.textContent = "Previous";
  prev.disabled = exposureDashboard.page <= 1;
  prev.addEventListener("click", () => {
    exposureDashboard.page -= 1;
    renderExposureMarkets(container, markets);
  });
  const next = document.createElement("button");
  next.type = "button";
  next.textContent = "Next";
  next.disabled = exposureDashboard.page >= totalPages;
  next.addEventListener("click", () => {
    exposureDashboard.page += 1;
    renderExposureMarkets(container, markets);
  });
  const info = document.createElement("span");
  info.textContent = `Page ${exposureDashboard.page} of ${totalPages} (${sorted.length} markets)`;
  pager.append(prev, info, next);
  container.appendChild(pager);
}
