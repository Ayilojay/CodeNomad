import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 4173);
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const manifestCandidates = [
  process.env.DEPLOYMENT_MANIFEST,
  join(root, "..", "deployments", "manifest.json"),
  join(root, "deployments", "manifest.json")
].filter(Boolean);

const isAddress = (value) => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
const isRpcUrl = (value) => {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
};

function validateNetwork(id, network) {
  if (!network || typeof network !== "object") return null;
  if (!isRpcUrl(network.rpcUrl)) return null;
  if (!network.contracts || typeof network.contracts !== "object") return null;
  const contracts = {};
  for (const [name, address] of Object.entries(network.contracts)) {
    if (!isAddress(address)) return null;
    contracts[name] = address;
  }
  return {
    id,
    label: typeof network.label === "string" && network.label ? network.label : id,
    chainId: Number.isInteger(network.chainId) ? network.chainId : null,
    rpcUrl: network.rpcUrl,
    contracts
  };
}

async function loadDeploymentManifest() {
  for (const candidate of manifestCandidates) {
    try {
      const raw = await readFile(candidate, "utf8");
      const parsed = JSON.parse(raw);
      const source = parsed && typeof parsed === "object" && parsed.networks ? parsed.networks : parsed;
      if (!source || typeof source !== "object") continue;
      const networks = {};
      for (const [id, network] of Object.entries(source)) {
        const validated = validateNetwork(id, network);
        if (validated) networks[id] = validated;
      }
      if (Object.keys(networks).length > 0) {
        return { source: candidate, networks };
      }
    } catch {
      // Try the next candidate; missing or invalid manifests are skipped.
    }
  }
  return { source: null, networks: {} };
}

const server = createServer(async (request, response) => {
  const requestedPath = request.url === "/" ? "/index.html" : request.url.split("?")[0];

  if (requestedPath === "/api/networks") {
    const manifest = await loadDeploymentManifest();
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ source: manifest.source, networks: manifest.networks }));
    return;
  }

  const filePath = normalize(join(root, requestedPath));

  if (!filePath.startsWith(root)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const body = await readFile(filePath);
    response.writeHead(200, { "Content-Type": contentTypes[extname(filePath)] || "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

server.listen(port, () => {
  console.log(`CodeNomad frontend running at http://localhost:${port}`);
});