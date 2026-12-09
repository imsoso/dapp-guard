# DApp Guard (`preflight`) Project Guide

DApp Guard (`preflight`) is a Node.js 22+ TypeScript ESM CLI for automated pre-launch / post-deploy inspection of Web3 DApps and global SaaS applications. Run commands below from the repository root.

## Repository map

- `src/cli.ts`: CLI entrypoint (`preflight` / `dapp-guard`) supporting `setup`, `check`, `run`, and `init` with standardized exit codes (`0`, `1`, `2`).
- `src/config/`: Zod schema validation (`schema.ts`) and `$ENV_VAR` placeholder resolution (`loader.ts`).
- `src/core/`: Shared Chromium/Chrome pool (`browser.ts`), same-origin auth-isolated parallel orchestrator with `19s + 6s` budgets (`runner.ts`), and deterministic capped scorer (`scorer.ts`).
- `src/detectors/`: WAF challenge detector (`waf.ts`), anti-false-positive DOM layout & Shadow DOM CTA occlusion detector (`layout.ts`), runtime error & network splitter (`runtime.ts`), viewport-fallback link scanner (`links.ts`), and read-only Web3 passive/active RPC + cross-viewport wallet modal probe (`web3.ts`).
- `src/utils/`: Two-layer secret redaction & `<TARGET_HOST>` masking (`redact.ts`), bilingual `en` / `zh` dictionary (`i18n.ts`).
- `src/ai/`: Allowlist-only AI diagnosis client with `5.5s` timeout degradation (`client.ts`, `prompt.ts`).
- `src/reporters/`: Single-file `<600KB` offline HTML side-by-side comparison report (`html.ts`), Markdown (`markdown.ts`), JSON (`json.ts`), and terminal summary renderer (`terminal.ts`).
- `demo/`: Dual-port fully offline test & recording range (`:4173` main DApp/SaaS pages + `:4174` cross-origin 403, Mock JSON-RPC, and Mock OpenAI-compatible LLM).
- `docs/prd-tech-spec.md`: PRD and technical specification (with v1.0.2 synchronized errata and known boundaries).
- `docs/day5-live-audit.md`: Day 5 live mainstream site false-positive audit and 30s bilingual demo video delivery record.

## Development and verification

- `npm install` — install dependencies.
- `npm run preflight -- setup` — install Playwright managed Chromium (falls back to local Google Chrome when available).
- `npm run typecheck` — run TypeScript strict check.
- `npm test` — run Vitest unit and dual-port offline golden snapshot tests.
- `npm run build` — bundle ESM CLI into `dist/cli.js`.
- `npm run demo` — start the dual-port offline demo servers (`:4173` and `:4174`).

## Security & redaction invariants

- **Never bypass CAPTCHAs or WAF challenges**: HTTP 200 or 403/503 challenge pages are marked `status: 'blocked'` and reported transparently.
- **Strict same-origin auth isolation**: Never pass `extraHTTPHeaders` globally to `browser.newContext()`; always inject custom auth headers only when `requestOrigin === targetOrigin` via `context.route` and same-origin checks in `links.ts`.
- **Read-only Web3 probing**: Active RPC probes must only call `ALLOWED_RPC_METHODS` (`eth_chainId`, `eth_blockNumber`). Never touch private keys, mnemonics, or write transactions.
- **Redact before truncation**: AI payloads must follow `redactText(raw) -> maskTargetHost(..., targetUrl) -> slice(0, 300)` so secrets cannot be split across truncation boundaries.
- **Do not commit generated reports or secrets**: Keep `node_modules/`, `dist/`, `reports/`, and `.env` untracked.
