# DApp Guard (`preflight`)

Lightweight pre-launch / post-deploy automated inspector CLI for **Web3 DApps & Global SaaS**:
one command runs **Desktop (`1440×900`) vs Mobile (`390×844`) layout break comparison**, **dead-link & runtime error capture**, and **read-only Web3 JSON-RPC / wallet modal probing** within a strict `25s` (`19s` collection + `6s` AI) budget, producing fully redacted offline single-file `report.html`, `report.md`, and `report.json`.

See [docs/prd-tech-spec.md](./docs/prd-tech-spec.md) for the full PRD, technical specification, and v1.0.2 errata.

## Requirements

- **Node.js `>= 22.0.0`** (Node 22 LTS / 24 LTS)
- Chromium via `npm run preflight -- setup` (`npx preflight setup`) or local Google Chrome

## Install and inspect a site

The npm package is not yet published. After publication, install and run it with:

```bash
npm install -g dapp-guard
preflight setup
preflight check https://example.com --no-ai
```

Run `preflight --help` for options. Use `preflight init` to create a configuration for batch checks.

## Development and offline demo

```bash
# Install dependencies
npm install

# (Optional) Install Playwright managed Chromium if Google Chrome is not present
npm run preflight -- setup

# Start the offline dual-port demo range (:4173 main DApp + :4174 cross-origin/Mock RPC/Mock LLM)
npm run demo

# Inspect a single URL (pass private RPC URLs / auth headers via env vars, never inline secrets!)
export DEMO_RPC_URL="http://127.0.0.1:4174/v2/demoSecretKey123456"
export PREFLIGHT_AI_API_KEY="demo-offline-key"
export PREFLIGHT_AI_BASE_URL="http://127.0.0.1:4174/v1"
export PREFLIGHT_AI_MODEL="mock-gpt-4o-mini"

npm run preflight -- check http://127.0.0.1:4173/dex-demo --rpc "$DEMO_RPC_URL" --lang zh

# Batch inspection with targets.json
npm run preflight -- init
npm run preflight -- run -c targets.json --strict
```

## Security & Privacy Guarantees

1. **Same-Origin Auth Isolation**: `auth.extraHTTPHeaders` and `--header` are injected strictly via `context.route` and hop-by-hop manual redirect checks in `links.ts` (`requestOrigin === targetOrigin`), preventing credential leakage to third-party scripts, CDNs, cross-origin links, or same-origin `30x` redirects jumping to external domains.
2. **Two-Layer Redaction**: Private provider subdomains (`*.quiknode.pro`, `*.p2pify.com`, `*.blastapi.io`, `*.chainstacklabs.com`), `/v1|v2|v3|rpc|api/<key>` (with or without URL scheme), UUIDs, long hex strings, sensitive query params, `Bearer`/`Basic` tokens, and key-value secrets (`x-api-key`, `apiKey`, `secret`, `token`, `password`) are redacted before persisting reports or calling LLMs, while semantic paths like `/docs/tokenomics-and-vesting-schedule` remain intact.
3. **AI Allowlist & `<TARGET_HOST>` Masking**: AI text diagnostics follow `redactText -> maskTargetHost -> slice(0, 300)` (covering sibling subdomains, bare hostnames, and multi-tenant hosting suffixes like `*.vercel.app` / `*.pages.dev`).
   - **Important (`--ai-vision`)**: When `--ai-vision` is enabled, compressed first-fold JPEG screenshots are sent **without pixel-level text/domain blurring** to your configured LLM endpoint. **Do not enable `--ai-vision` on confidential unreleased Staging pages.**
4. **Read-Only Web3, Anti-Bot & Local Network Scope**: Active RPC probes strictly execute `eth_chainId` and `eth_blockNumber` only. Private keys and write operations are never touched. Cloudflare / Turnstile / CAPTCHA challenge pages are immediately reported as `blocked` (`INCONCLUSIVE`) and never bypassed. Note: as a local CLI, dead-link scanning probes `<a href>` URLs rendered by the target page from your local machine (including localhost/intranet URLs for internal Staging checks); if wrapping `preflight` inside a hosted multi-tenant web service, add DNS/IP SSRF blocking against private and cloud-metadata ranges.

## Exit Codes

- `0`: Completed normally (when `--strict` is off and `INCONCLUSIVE` occurs, exits `0` with a highlighted warning banner).
- `1`: CLI flag conflict (e.g., `--no-ai --ai-vision`), config validation failure, host error, or missing Chromium (`Run "preflight setup" first`).
- `2`: Gate failure under `--strict` when any target verdict is `BLOCK` or `INCONCLUSIVE`.
