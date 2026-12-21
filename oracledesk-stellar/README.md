# OracleDesk Stellar

OracleDesk Stellar provides the x402 payment-gated HTTP surface for the OracleDesk agents. This document records the transport hardening defaults and the compatibility policy for the published OpenAPI contract.

## x402 HTTP transport defaults

The x402 server applies the following limits and defaults to every request. They are enforced before any payment verification or settlement logic runs.

### Request body limits

- Maximum request body size: **1 MiB** (`1024 * 1024` bytes).
- Oversized payloads are rejected with HTTP `413` and the stable error envelope:

```json
{
  "error": {
    "code": "payload_too_large",
    "message": "Request body exceeds the configured maximum size."
  }
}
```

### Timeouts

- Request read timeout: **15s**.
- Response write timeout: **30s**.
- Idle keep-alive timeout: **60s**.
- Upstream/payment verification timeout: **10s**.

Requests that exceed a timeout fail with the stable error envelope (`code: "request_timeout"`, HTTP `408` or `504` depending on the stage).

### Secure response headers

Every x402 response includes:

| Header | Value |
| --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `no-referrer` |
| `Cache-Control` | `no-store` |

### Trusted-proxy policy

Forwarded headers (`X-Forwarded-For`, `X-Forwarded-Proto`, `Forwarded`) are **only** honored when the immediate peer address matches the configured trusted-proxy allowlist (`X402_TRUSTED_PROXIES`, comma-separated CIDRs or IPs). When the peer is not trusted, forwarded headers are ignored and the direct socket address/protocol is used. This prevents client-supplied forwarding headers from spoofing the client identity or scheme.

### Method handling

Unsupported HTTP methods are rejected with HTTP `405` and an `Allow` header **before** payment verification or settlement is attempted. The x402 endpoints accept only the methods documented in the OpenAPI schema (e.g. `POST` for payment submission, `GET` for resource retrieval).

## OpenAPI contract and compatibility policy

- The published OpenAPI schema is the source of truth for routes, error envelopes, constraints, and pagination.
- **Additive changes** (new optional fields, new routes, new error codes) are backward compatible and may ship in minor versions.
- **Breaking changes** (removing/renaming fields, tightening constraints, changing error shapes, changing pagination semantics) require a major version bump and a deprecation window of at least one minor release.
- Deprecated fields/routes are marked `deprecated: true` in the schema and documented in the changelog before removal.
- All failures use the documented stable error envelope: `{ "error": { "code": string, "message": string } }`.

## Validation

Contract and compatibility tests are network-independent and deterministic in CI. Run the focused test command for the changed package:

```bash
# from the repository root
npm test --workspace oracledesk-stellar
```

No external prerequisites (no localnet, no live RPC) are required for the contract tests; they use deterministic fixtures. Exercising the full payment flow locally additionally requires a localnet Stellar node and a funded test account.
