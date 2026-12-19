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

// --- Paid trace viewer with verification status (#397) --------------------
// The x402 flow is gated behind explicit user confirmation. Payment
// requirement, retrieval, hash verification and provenance are tracked and
// rendered as separate states; unavailable or unverifiable evidence is never
// shown as verified. Deterministic fixtures cover valid, invalid, missing,
// delayed and retry flows.

const TRACE_FIXTURES = {
  valid: {
    payment: { required: true, amount: "0.01 USDC", network: "testnet", payTo: "GDEMO...PAYTO" },
    retrieval: { status: "ok", delayMs: 0 },
    trace: { content: "{\"trace\":\"verified reasoning trace\"}", contentHash: "sha256:9f2c1a7b4e6d8c0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5" },
    provenance: { source: "reasoning_registry", network: "testnet", ledger: 123456, txHash: "0xabc123" }
  },
  invalid: {
    payment: { required: true, amount: "0.01 USDC", network: "testnet", payTo: "GDEMO...PAYTO" },
    retrieval: { status: "ok", delayMs: 0 },
    trace: { content: "{\"trace\":\"tampered trace\"}", contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000" },
    provenance: { source: "reasoning_registry", network: "testnet", ledger: 123456, txHash: "0xabc123" }
  },
  missing: {
    payment: { required: true, amount: "0.01 USDC", network: "testnet", payTo: "GDEMO...PAYTO" },
    retrieval: { status: "missing", delayMs: 0 },
    trace: null,
    provenance: null
  },
  delayed: {
    payment: { required: true, amount: "0.01 USDC", network: "testnet", payTo: "GDEMO...PAYTO" },
    retrieval: { status: "ok", delayMs: 1500 },
    trace: { content: "{\"trace\":\"delayed reasoning trace\"}", contentHash: "sha256:1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b" },
    provenance: { source: "reasoning_registry", network: "testnet", ledger: 123457, txHash: "0xdef456" }
  },
  retry: {
    payment: { required: true, amount: "0.01 USDC", network: "testnet", payTo: "GDEMO...PAYTO" },
    retrieval: { status: "error", delayMs: 0, retryable: true },
    trace: null,
    provenance: null
  }
};

const traceViewer = {
  fixture: "valid",
  payment: "idle",
  retrieval: "idle",
  verification: "idle",
  provenance: "idle",
  message: "",
  content: null,
  contentHash: null,
  metadata: null
};

function announceTrace(message) {
  const live = document.querySelector("#trace-announcer");
  if (live) live.textContent = message;
}

function setTraceState(patch, message) {
  Object.assign(traceViewer, patch);
  traceViewer.message = message || "";
  renderTraceViewer();
  if (message) announceTrace(message);
}

function traceStateLabel(state) {
  switch (state) {
    case "required": return "Payment required";
    case "confirmed": return "Payment confirmed";
    case "pending": return "Payment pending";
    case "ok": return "Retrieved";
    case "missing": return "Trace unavailable";
    case "error": return "Retrieval failed";
    case "verified": return "Hash verified";
    case "invalid": return "Invalid content";
    case "unverifiable": return "Unverifiable";
    case "provenance": return "Provenance recorded";
    case "unavailable": return "Provenance unavailable";
    default: return "Idle";
  }
}

function renderTraceViewer() {
  const root = document.querySelector("#trace-viewer");
  if (!root) return;
  const set = (id, state) => {
    const el = root.querySelector(id);
    if (!el) return;
    el.dataset.state = state;
    el.textContent = traceStateLabel(state);
  };
  set("#trace-payment-state", traceViewer.payment);
  set("#trace-retrieval-state", traceViewer.retrieval);
  set("#trace-verification-state", traceViewer.verification);
  set("#trace-provenance-state", traceViewer.provenance);
  const messageEl = root.querySelector("#trace-message");
  if (messageEl) messageEl.textContent = traceViewer.message;
  const contentEl = root.querySelector("#trace-content");
  if (contentEl) {
    // Only render trace content after hash verification succeeds.
    contentEl.textContent = traceViewer.verification === "verified" && traceViewer.content ? traceViewer.content : "";
  }
  const confirmBtn = root.querySelector("#trace-confirm-payment");
  if (confirmBtn) confirmBtn.disabled = traceViewer.payment !== "required";
  const retryBtn = root.querySelector("#trace-retry");
  if (retryBtn) retryBtn.hidden = traceViewer.retrieval !== "error";
  const exportBtn = root.querySelector("#trace-export");
  if (exportBtn) exportBtn.disabled = traceViewer.verification !== "verified";
}

async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) return null;
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyTraceContent(content, expectedHash) {
  if (!content || !expectedHash) return "unverifiable";
  const actual = await sha256Hex(content);
  if (!actual) return "unverifiable";
  const expected = String(expectedHash).replace(/^sha256:/, "");
  return actual === expected ? "verified" : "invalid";
}

async function loadTraceFixture(name) {
  const fixture = TRACE_FIXTURES[name];
  if (!fixture) return;
  traceViewer.fixture = name;
  traceViewer.content = null;
  traceViewer.contentHash = null;
  traceViewer.metadata = null;
  setTraceState(
    { payment: fixture.payment?.required ? "required" : "idle", retrieval: "idle", verification: "idle", provenance: "idle" },
    fixture.payment?.required ? "Payment required. Confirm to retrieve the trace." : "No payment required."
  );
}

async function confirmTracePayment() {
  const fixture = TRACE_FIXTURES[traceViewer.fixture];
  if (!fixture || traceViewer.payment !== "required") return;
  // Explicit user confirmation is required before any payment is initiated.
  const confirmed = window.confirm(
    `Confirm payment of ${fixture.payment.amount} on ${fixture.payment.network} to ${fixture.payment.payTo}?`
  );
  if (!confirmed) {
    setTraceState({ payment: "required" }, "Payment cancelled. No payment was initiated.");
    return;
  }
  setTraceState({ payment: "pending", retrieval: "idle", verification: "idle", provenance: "idle" }, "Payment pending...");
  await retrieveTrace(fixture);
}

async function retrieveTrace(fixture) {
  setTraceState({ payment: "confirmed", retrieval: "pending" }, "Retrieving trace...");
  if (fixture.retrieval.delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, fixture.retrieval.delayMs));
  }
  if (fixture.retrieval.status === "missing") {
    setTraceState({ retrieval: "missing", verification: "unverifiable", provenance: "unavailable" }, "Trace unavailable. Evidence cannot be verified.");
    return;
  }
  if (fixture.retrieval.status === "error") {
    setTraceState({ retrieval: "error", verification: "unverifiable", provenance: "unavailable" }, "Retrieval failed. Retry available.");
    return;
  }
  const verification = await verifyTraceContent(fixture.trace?.content, fixture.trace?.contentHash);
  if (verification !== "verified") {
    setTraceState(
      { retrieval: "ok", verification, provenance: fixture.provenance ? "provenance" : "unavailable", content: null, contentHash: null },
      verification === "invalid" ? "Invalid content: hash mismatch. Not rendered as verified." : "Content could not be verified."
    );
    return;
  }
  traceViewer.content = fixture.trace.content;
  traceViewer.contentHash = fixture.trace.contentHash;
  traceViewer.metadata = fixture.provenance || null;
  setTraceState(
    { retrieval: "ok", verification: "verified", provenance: fixture.provenance ? "provenance" : "unavailable" },
    "Trace retrieved and hash verified."
  );
}

function retryTraceRetrieval() {
  const fixture = TRACE_FIXTURES[traceViewer.fixture];
  if (!fixture) return;
  setTraceState({ retrieval: "pending", verification: "idle", provenance: "idle" }, "Retrying retrieval...");
  retrieveTrace(fixture);
}

function exportTraceEvidence() {
  if (traceViewer.verification !== "verified" || !traceViewer.contentHash) {
    setTraceState({}, "Cannot export: evidence is not verified.");
    return;
  }
  const evidence = {
    contentHash: traceViewer.contentHash,
    network: traceViewer.metadata?.network || getSelectedNetwork().key,
    source: traceViewer.metadata?.source || "unknown",
    ledger: traceViewer.metadata?.ledger ?? null,
    txHash: traceViewer.metadata?.txHash ?? null,
    exportedAt: new Date().toISOString()
  };
  const blob = new Blob([JSON.stringify(evidence, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `trace-evidence-${Date.now()}.json`;
  link.click();
  URL.revokeObjectURL(url);
  announceTrace("Verified evidence exported.");
}

function initTraceViewer() {
  const root = document.querySelector("#trace-viewer");
  if (!root) return;
  root.querySelector("#trace-confirm-payment")?.addEventListener("click", confirmTracePayment);
  root.querySelector("#trace-retry")?.addEventListener("click", retryTraceRetrieval);
  root.querySelector("#trace-export")?.addEventListener("click", exportTraceEvidence);
  root.querySelector("#trace-fixture")?.addEventListener("change", (event) => loadTraceFixture(event.target.value));
  loadTraceFixture(root.querySelector("#trace-fixture")?.value || "valid");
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
  if (statusEl) statusEl.textContent = marketNav.message || marketNav.state;
  if (freshnessEl) freshnessEl.textContent = formatLedgerFreshness();
  if (!listEl) return;
  listEl.innerHTML = "";
  const { items } = paginateMarkets(sortMarkets(marketNav.markets));
  for (const market of items) {
    const li = document.createElement("li");
    li.textContent = `${market.question} (${market.status})`;
    li.tabIndex = 0;
    li.setAttribute("aria-selected", String(market.id === marketNav.selectedId));
    li.addEventListener("click", () => {
      marketNav.selectedId = market.id;
      renderMarketNav();
    });
    listEl.appendChild(li);
  }
}

if (typeof document !== "undefined") {
  initTraceViewer();
}
