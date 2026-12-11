# DApp Guard

**A pre-launch and post-deploy inspection CLI for Web3 DApps and SaaS sites.** Check responsive layouts, broken links, runtime failures, and read-only Web3 connectivity in one report.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) ![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen)

English | [简体中文](README.zh-CN.md)

![Offline demo of the preflight CLI](docs/assets/demo.gif)

## Why DApp Guard?

- **Responsive checks:** compare desktop and mobile views, detect overflow, obscured buttons, broken images, and suspected blank screens.
- **Site health:** capture console and page errors, failed network requests, and broken or unverified links.
- **Read-only Web3:** observe HTTP JSON-RPC traffic, probe configured endpoints, and check wallet dialogs without signing or sending transactions.
- **Portable reports:** produce offline HTML, Markdown, and JSON reports with redacted diagnostic data. Optional AI diagnostics use an allowlist.
- **Bounded collection:** the target budget is 19 seconds for collection and 6 seconds for AI and output; timeouts produce partial results.

## Screenshots

The offline demo intentionally contains layout and runtime faults. Red boxes identify detected elements.

| Desktop | Mobile |
| --- | --- |
| ![Desktop report screenshot](docs/assets/desktop-annotated.jpg) | ![Mobile report screenshot](docs/assets/mobile-annotated.jpg) |

## Quick start

**Requirements:** Node.js 22 or later and Google Chrome or Playwright Chromium. Install from npm:

```bash
npm install -g dapp-guard
preflight setup
preflight check https://example.com --no-ai
```

For development or the offline demo, run from source:

```bash
git clone https://github.com/imsoso/dapp-guard.git
cd dapp-guard
npm install
npm run preflight -- setup  # install Chromium if needed
npm run preflight -- check https://example.com --no-ai
```

Reports are written locally. Run `npm run preflight -- check --help` for output options. For a fully offline demo, start `npm run demo` in another terminal and inspect `http://127.0.0.1:4173/dex-demo`.

## CLI reference

| Command | Purpose |
| --- | --- |
| `npm run preflight -- setup` | Install Playwright Chromium. |
| `npm run preflight -- check <url> --no-ai` | Inspect one URL without AI diagnostics. |
| `npm run preflight -- check <url> --web3 --rpc <url>` | Enable Web3 inspection and probe an RPC endpoint. Pass private endpoints through environment variables. |
| `npm run preflight -- init` | Create an example target configuration. |
| `npm run preflight -- run -c targets.json --strict` | Inspect configured targets; fail the gate on BLOCK or INCONCLUSIVE. |

Use `--lang zh` for Chinese output, `--format html,md,json` to select report formats, and `--open` to open the report. See `--help` for the full options and [targets.example.json](targets.example.json) for configuration.

## How it works

```mermaid
flowchart LR
  A[URL or target configuration] --> B[Isolated desktop and mobile browsers]
  B --> C[Layout, runtime and link detectors]
  B --> D[Read-only Web3 probes]
  C --> E[Redaction and deterministic scoring]
  D --> E
  E --> F[HTML, Markdown and JSON reports]
  E --> G[Optional AI diagnosis]
```

The CLI uses Playwright for browser collection, a deterministic scorer for verdicts, and optional AI for explanatory suggestions. See the [technical specification](docs/prd-tech-spec.md) and [live-site audit](docs/day5-live-audit.md) for scope and recorded observations.

## Security and limitations

Active RPC calls are limited to `eth_chainId` and `eth_blockNumber`. WAF challenges are reported as blocked and are not bypassed. Same-origin credentials are isolated from cross-origin requests. Link checks run from your machine and can reach local or private addresses; add network restrictions before using this as a hosted service. WebSocket frame-level JSON-RPC analysis is outside the MVP.

Text is redacted before reports and AI requests, but `--ai-vision` sends screenshots to the configured model endpoint without pixel-level masking. Do not use it on confidential pages unless you accept that disclosure.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the project layout. Exit code `0` means the command completed, `1` indicates a configuration or execution error, and `2` indicates a BLOCK or INCONCLUSIVE verdict with `--strict`.

## License

[MIT](LICENSE)
