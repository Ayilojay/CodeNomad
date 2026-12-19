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

// --- Accessible responsive market navigation (#396) ----------------------
// Market selection, status, controls and notifications are keyboard-operable
// and screen-reader labeled. Data is only ever rendered from the live verified
// API/indexer response with an explicit ledger freshness stamp; loading, empty,
// stale, partial and dependency-error states are surfaced explicitly and no
// fixture data is ever presented as production data.

const MARKET_PAGE_SIZE = 10;
const MARKET_STALE_AFTER_MS = 60_000;
const MARKET_SORT_KEYS = ["id", "question", "status", "totalVolume", "ledger"];

const marketNav = {
  markets: [],
  sortKey: "id",
  sortDir: "asc",
  page: 1,
  selectedId: null,
  state: "loading",
  message: "",
  ledger: null,
  fetchedAt: 0,
  partial: false
};

function announceMarket(message) {
  const live = document.querySelector("#market-announcer");
  if (live) live.textContent = message;
}

function setMarketState(state, message) {
  marketNav.state = state;
  marketNav.message = message || "";
  renderMarketNav();
  if (message) announceMarket(message);
}

function formatLedgerFreshness() {
  if (!marketNav.ledger) return "Ledger freshness unavailable";
  const ageMs = Date.now() - marketNav.fetchedAt;
  const stale = ageMs > MARKET_STALE_AFTER_MS;
  const ageLabel = stale ? "stale" : "fresh";
  return `Ledger ${marketNav.ledger} · ${ageLabel} (${Math.round(ageMs / 1000)}s ago)`;
}

function normalizeMarket(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = raw.id ?? raw.market_id ?? null;
  if (id === null || id === undefined) return null;
  const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "unknown";
  return {
    id: String(id),
    question: typeof raw.question === "string" && raw.question.trim() ? raw.question : "Untitled market",
    status,
    totalVolume: Number.isFinite(Number(raw.total_volume ?? raw.totalVolume)) ? Number(raw.total_volume ?? raw.totalVolume) : null,
    ledger: Number.isFinite(Number(raw.ledger)) ? Number(raw.ledger) : null,
    resolved: status === "resolved" || status === "void"
  };
}

function sortMarkets(markets) {
  const dir = marketNav.sortDir === "desc" ? -1 : 1;
  const key = marketNav.sortKey;
  return [...markets].sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    if (av === null || av === undefined) return 1;
    if (bv === null || bv === undefined) return -1;
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });
}

function paginateMarkets(markets) {
  const totalPages = Math.max(1, Math.ceil(markets.length / MARKET_PAGE_SIZE));
  marketNav.page = Math.min(Math.max(1, marketNav.page), totalPages);
  const start = (marketNav.page - 1) * MARKET_PAGE_SIZE;
  return { items: markets.slice(start, start + MARKET_PAGE_SIZE), totalPages };
}

function renderMarketNav() {
  const root = document.querySelector("#market-nav");
  if (!root) return;
  const statusEl = root.querySelector("#market-status");
  const freshnessEl = root.querySelector("#market-freshness");
  const listEl = root.querySelector("#market-list");
  const pagerEl = root.querySelector("#market-pager");
  const totalEl = root.querySelector("#market-total");
  const retryBtn = root.querySelector("#market-retry");

  if (statusEl) {
    statusEl.dataset.state = marketNav.state;
    statusEl.textContent = marketNav.message;
  }
  if (freshnessEl) freshnessEl.textContent = formatLedgerFreshness();
  if (retryBtn) retryBtn.hidden = marketNav.state !== "error" && marketNav.state !== "stale";

  if (!listEl) return;
  listEl.textContent = "";

  if (marketNav.state === "loading") {
    const li = document.createElement("li");
    li.className = "market-placeholder";
    li.textContent = "Loading markets…";
    listEl.appendChild(li);
    if (totalEl) totalEl.textContent = "";
    if (pagerEl) pagerEl.textContent = "";
    return;
  }

  if (marketNav.state === "empty") {
    const li = document.createElement("li");
    li.className = "market-placeholder";
    li.textContent = "No markets available yet.";
    listEl.appendChild(li);
    if (totalEl) totalEl.textContent = "0 markets";
    if (pagerEl) pagerEl.textContent = "";
    return;
  }

  if (marketNav.state === "error") {
    const li = document.createElement("li");
    li.className = "market-placeholder";
    li.textContent = marketNav.message || "Unable to load markets.";
    listEl.appendChild(li);
    if (totalEl) totalEl.textContent = "";
    if (pagerEl) pagerEl.textContent = "";
    return;
  }

  const sorted = sortMarkets(marketNav.markets);
  const { items, totalPages } = paginateMarkets(sorted);

  items.forEach((market) => {
    const li = document.createElement("li");
    li.className = "market-item";
    li.dataset.status = market.status;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "market-select";
    btn.setAttribute("aria-pressed", String(marketNav.selectedId === market.id));
    btn.setAttribute(
      "aria-label",
      `${market.question}, status ${market.status}${market.totalVolume === null ? ", volume unavailable" : `, volume ${market.totalVolume}`}`
    );
    btn.textContent = market.question;
    btn.addEventListener("click", () => {
      marketNav.selectedId = market.id;
      announceMarket(`Selected market ${market.question}`);
      renderMarketNav();
    });
    li.appendChild(btn);
    const badge = document.createElement("span");
    badge.className = "market-status";
    badge.textContent = market.status;
    li.appendChild(badge);
    listEl.appendChild(li);
  });

  if (totalEl) {
    totalEl.textContent = `${sorted.length} market${sorted.length === 1 ? "" : "s"}${marketNav.partial ? " (partial data)" : ""}`;
  }
  if (pagerEl) {
    pagerEl.textContent = "";
    const prev = document.createElement("button");
    prev.type = "button";
    prev.textContent = "Previous";
    prev.disabled = marketNav.page <= 1;
    prev.setAttribute("aria-label", "Previous page of markets");
    prev.addEventListener("click", () => {
      marketNav.page -= 1;
      renderMarketNav();
    });
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "Next";
    next.disabled = marketNav.page >= totalPages;
    next.setAttribute("aria-label", "Next page of markets");
    next.addEventListener("click", () => {
      marketNav.page += 1;
      renderMarketNav();
    });
    const label = document.createElement("span");
    label.textContent = `Page ${marketNav.page} of ${totalPages}`;
    pagerEl.appendChild(prev);
    pagerEl.appendChild(label);
    pagerEl.appendChild(next);
  }
}

async function loadMarkets() {
  setMarketState("loading", "Loading markets…");
  try {
    const response = await fetch(`${apiBase}/markets`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const rawList = Array.isArray(payload) ? payload : Array.isArray(payload?.markets) ? payload.markets : null;
    if (!rawList) throw new Error("Malformed market payload");
    const normalized = rawList.map(normalizeMarket).filter(Boolean);
    marketNav.markets = normalized;
    marketNav.ledger = payload?.ledger ?? payload?.ledger_sequence ?? null;
    marketNav.fetchedAt = Date.now();
    marketNav.partial = normalized.length !== rawList.length;
    if (normalized.length === 0) {
      setMarketState("empty", "No markets available yet.");
      return;
    }
    const stale = marketNav.ledger === null;
    setMarketState(stale ? "stale" : "ready", stale ? "Ledger freshness unavailable; data may be stale." : "");
  } catch (error) {
    setMarketState("error", `Unable to load markets: ${error.message}. Retry when the API/indexer is reachable.`);
  }
}

function initMarketNav() {
  const root = document.querySelector("#market-nav");
  if (!root) return;
  const sortSelect = root.querySelector("#market-sort");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      const [key, dir] = String(sortSelect.value).split(":");
      if (MARKET_SORT_KEYS.includes(key)) {
        marketNav.sortKey = key;
        marketNav.sortDir = dir === "desc" ? "desc" : "asc";
        marketNav.page = 1;
        renderMarketNav();
      }
    });
  }
  const retryBtn = root.querySelector("#market-retry");
  if (retryBtn) retryBtn.addEventListener("click", () => loadMarkets());
  loadMarkets();
}

// --- Safe quote, slippage and deadline transaction flows (#395) ----------
// Every trade must be quoted against the current contract state, bounded by an
// explicit slippage tolerance and deadline, simulated before signing, and
// surfaced through explicit pending/success/failure states. We never submit an
// unbounded price or sign against stale account state.

const TX_STATES = {
  idle: "idle",
  quoting: "quoting",
  quoted: "quoted",
  simulating: "simulating",
  awaiting_signature: "awaiting_signature",
  pending: "pending",
  success: "success",
  failure: "failure"
};

const txFlow = {
  state: TX_STATES.idle,
  quote: null,
  quoteFetchedAt: 0,
  slippageBps: null,
  deadlineSeconds: null,
  simulation: null,
  hash: null,
  message: "",
  recovery: null
};

const QUOTE_MAX_AGE_MS = 30_000;
const MAX_SLIPPAGE_BPS = 5_000;
const MAX_DEADLINE_SECONDS = 3_600;

function setTxState(state, message, recovery) {
  txFlow.state = state;
  txFlow.message = message || "";
  txFlow.recovery = recovery || null;
  renderTxFlow();
}

function renderTxFlow() {
  const root = document.querySelector("#tx-flow");
  if (!root) return;
  const status = root.querySelector("#tx-status");
  const detail = root.querySelector("#tx-detail");
  const recoveryEl = root.querySelector("#tx-recovery");
  const submitBtn = root.querySelector("#tx-submit");
  if (status) {
    status.dataset.state = txFlow.state;
    status.textContent = txFlow.message;
  }
  if (detail) {
    detail.textContent = "";
    if (txFlow.quote) {
      const q = txFlow.quote;
      const dl = document.createElement("dl");
      dl.className = "tx-quote";
      const rows = [
        ["Amount in", q.amountIn],
        ["Amount out (quoted)", q.amountOut],
        ["Min received", q.minAmountOut],
        ["Slippage (bps)", txFlow.slippageBps],
        ["Deadline (s)", txFlow.deadlineSeconds]
      ];
      rows.forEach(([label, value]) => {
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.textContent = value === undefined || value === null ? "—" : String(value);
        dl.appendChild(dt);
        dl.appendChild(dd);
      });
      detail.appendChild(dl);
    }
    if (txFlow.hash) {
      const link = document.createElement("p");
      link.className = "tx-hash";
      link.textContent = `Transaction: ${txFlow.hash}`;
      detail.appendChild(link);
    }
  }
  if (recoveryEl) {
    recoveryEl.textContent = txFlow.recovery ? txFlow.recovery : "";
  }
  if (submitBtn) {
    const busy = [TX_STATES.quoting, TX_STATES.simulating, TX_STATES.awaiting_signature, TX_STATES.pending].includes(txFlow.state);
    submitBtn.disabled = busy || !txFlow.quote;
  }
}

function validateTxBounds(slippageBps, deadlineSeconds) {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    return `Slippage must be an explicit integer between 0 and ${MAX_SLIPPAGE_BPS} bps.`;
  }
  if (!Number.isInteger(deadlineSeconds) || deadlineSeconds <= 0 || deadlineSeconds > MAX_DEADLINE_SECONDS) {
    return `Deadline must be a
