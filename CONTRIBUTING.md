# Contributing

Issues and pull requests are welcome. Please describe the problem, steps to reproduce it, and the expected behavior. Do not include credentials or private reports.

## Setup

Use Node.js 22 or later and Chrome or Playwright Chromium:

```bash
npm install
npm run preflight -- setup
npm run demo
```

In another terminal, run `npm run preflight -- check http://127.0.0.1:4173/dex-demo --no-ai`.

## Project layout

- `src/detectors/`: layout, runtime, link, WAF, and Web3 checks.
- `src/core/`: browser management, orchestration, and scoring.
- `src/reporters/`: HTML, Markdown, JSON, and terminal output.
- `demo/`: offline test sites and mock services.
- `tests/`: unit, regression, and offline end-to-end tests.

Before submitting a pull request, run `npm run typecheck`, `npm test`, and `npm run build`. Browser tests need a working Chrome or Playwright Chromium. Keep active RPC methods read-only, preserve same-origin credential isolation, and do not commit generated reports or secrets.
