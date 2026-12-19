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
    return `Deadline must be an explicit integer between 1 and ${MAX_DEADLINE_SECONDS} seconds.`;
  }
  return null;
}

function isQuoteFresh() {
  return Boolean(txFlow.quote) && Date.now() - txFlow.quoteFetchedAt <= QUOTE_MAX_AGE_MS;
}

function assertWalletReady() {
  if (!walletState.connected || !walletState.publicKey) {
    return { ok: false, reason: "disconnected", message: "Connect a wallet before trading.", recovery: "Connect your wallet and retry." };
  }
  if (walletState.network !== expectedNetwork) {
    return { ok: false, reason: "wrong_network", message: `Wallet is on ${walletState.network || "unknown"}; expected ${expectedNetwork}.`, recovery: "Switch your wallet to the expected network and retry." };
  }
  const { config } = getSelectedNetwork();
  if (!isValidManifest(config?.manifest)) {
    return { ok: false, reason: "no_manifest", message: "No validated deployment manifest for this network.", recovery: "Select a supported network." };
  }
  return { ok: true };
}

async function fetchQuote({ amountIn, tokenIn, tokenOut }) {
  const { config } = getSelectedNetwork();
  const response = await fetch(`${apiBase}/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      network: config.network,
      contract: deployment.market_core,
      amountIn,
      tokenIn,
      tokenOut
    }),
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`Quote failed (${response.status})`);
  const quote = await response.json();
  if (!quote || quote.amountOut === undefined || quote.amountOut === null) {
    throw new Error("Quote response missing amountOut");
  }
  return quote;
}

async function requestQuote(params) {
  const boundsError = validateTxBounds(txFlow.slippageBps, txFlow.deadlineSeconds);
  if (boundsError) {
    setTxState(TX_STATES.failure, boundsError, "Set explicit slippage and deadline bounds.");
    return;
  }
  const walletCheck = assertWalletReady();
  if (!walletCheck.ok) {
    setTxState(TX_STATES.failure, walletCheck.message, walletCheck.recovery);
    return;
  }
  setTxState(TX_STATES.quoting, "Fetching current contract quote…");
  try {
    const quote = await fetchQuote(params);
    txFlow.quote = quote;
    txFlow.quoteFetchedAt = Date.now();
    const minOut = Math.floor(Number(quote.amountOut) * (1 - txFlow.slippageBps / 10_000));
    txFlow.quote.minAmountOut = minOut;
    setTxState(TX_STATES.quoted, "Quote received. Review bounds before submitting.");
  } catch (err) {
    txFlow.quote = null;
    setTxState(TX_STATES.failure, err.message || "Quote failed.", "Retry the quote.");
  }
}

async function simulateTransaction() {
  const { config } = getSelectedNetwork();
  const response = await fetch(`${apiBase}/simulate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      network: config.network,
      contract: deployment.market_core,
      account: walletState.publicKey,
      quote: txFlow.quote,
      slippageBps: txFlow.slippageBps,
      deadlineSeconds: txFlow.deadlineSeconds
    }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success === false) {
    throw new Error(result.error || `Simulation failed (${response.status})`);
  }
  return result;
}

async function submitTransaction() {
  const boundsError = validateTxBounds(txFlow.slippageBps, txFlow.deadlineSeconds);
  if (boundsError) {
    setTxState(TX_STATES.failure, boundsError, "Set explicit slippage and deadline bounds.");
    return;
  }
  const walletCheck = assertWalletReady();
  if (!walletCheck.ok) {
    setTxState(TX_STATES.failure, walletCheck.message, walletCheck.recovery);
    return;
  }
  if (!isQuoteFresh()) {
    setTxState(TX_STATES.failure, "Quote is missing or stale. Refresh the quote before submitting.", "Request a fresh quote.");
    return;
  }
  setTxState(TX_STATES.simulating, "Simulating transaction before signing…");
  try {
    txFlow.simulation = await simulateTransaction();
  } catch (err) {
    setTxState(TX_STATES.failure, err.message || "Simulation failed.", "Adjust bounds or refresh the quote, then retry.");
    return;
  }
  setTxState(TX_STATES.awaiting_signature, "Awaiting wallet signature…");
  try {
    const { config } = getSelectedNetwork();
    const signed = await fetch(`${apiBase}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        network: config.network,
        contract: deployment.market_core,
        account: walletState.publicKey,
        quote: txFlow.quote,
        slippageBps: txFlow.slippageBps,
        deadlineSeconds: txFlow.deadlineSeconds,
        simulation: txFlow.simulation
      }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await signed.json().catch(() => ({}));
    if (!signed.ok) {
      const reason = result.error || `Submission failed (${signed.status})`;
      const isRejection = /reject|denied|cancel/i.test(reason);
      setTxState(
        TX_STATES.failure,
        isRejection ? "Transaction rejected in wallet." : reason,
        isRejection ? "Approve the transaction in your wallet and retry." : "Refresh the quote and retry."
      );
      return;
    }
    txFlow.hash = result.hash || null;
    setTxState(TX_STATES.pending, "Transaction submitted. Waiting for confirmation…");
    await waitForConfirmation(result.hash);
  } catch (err) {
    setTxState(TX_STATES.failure, err.message || "Submission failed.", "Retry the transaction.");
  }
}

async function waitForConfirmation(hash) {
  if (!hash) {
    setTxState(TX_STATES.success, "Transaction submitted.");
    return;
  }
  const { config } = getSelectedNetwork();
  try {
    const response = await fetch(`${apiBase}/tx/${encodeURIComponent(hash)}?network=${encodeURIComponent(config.network)}`, {
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status === "failed") {
      setTxState(TX_STATES.failure, result.error || "Transaction failed on-chain.", "Review the failure and retry with a fresh quote.");
      return;
    }
    setTxState(TX_STATES.success, "Transaction confirmed.");
  } catch (err) {
    setTxState(TX_STATES.failure, err.message || "Confirmation check failed.", "Check the explorer for status and retry if needed.");
  }
}

function initTxFlow() {
  const root = document.querySelector("#tx-flow");
  if (!root) return;
  const slippageInput = root.querySelector("#tx-slippage");
  const deadlineInput = root.querySelector("#tx-deadline");
  const quoteBtn = root.querySelector("#tx-quote");
  const submitBtn = root.querySelector("#tx-submit");
  const readBounds = () => {
    txFlow.slippageBps = slippageInput && slippageInput.value !== "" ? Number(slippageInput.value) : null;
    txFlow.deadlineSeconds = deadlineInput && deadlineInput.value !== "" ? Number(deadlineInput.value) : null;
  };
  slippageInput?.addEventListener("input", readBounds);
  deadlineInput?.addEventListener("input", readBounds);
  quoteBtn?.addEventListener("click", () => {
    readBounds();
    const amountIn = Number(root.querySelector("#tx-amount")?.value || 0);
    requestQuote({ amountIn, tokenIn: root.querySelector("#tx-token-in")?.value, tokenOut: root.querySelector("#tx-token-out")?.value });
  });
  submitBtn?.addEventListener("click", () => {
    readBounds();
    submitTransaction();
  });
  renderTxFlow();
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

initTxFlow();
