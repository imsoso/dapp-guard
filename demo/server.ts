import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body?: string;
}

export interface DemoServerState {
  mainRequests: RecordedRequest[];
  auxRequests: RecordedRequest[];
  activeOrPassiveRpcMethods: string[];
  lastAiRequestBody: unknown;
}

export function createDemoState(): DemoServerState {
  return {
    mainRequests: [],
    auxRequests: [],
    activeOrPassiveRpcMethods: [],
    lastAiRequestBody: null,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function buildDexDemoHtml(auxOrigin: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AcmeSwap v3 — Cross-Chain Liquidity DEX</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      background: #0b1020;
      color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100%;
    }
    header.topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      background: rgba(15, 23, 42, 0.96);
      border-bottom: 1px solid #1e293b;
    }
    .brand {
      font-weight: 700;
      font-size: 18px;
      color: #38bdf8;
      letter-spacing: -0.02em;
    }
    .nav-links {
      display: flex;
      gap: 14px;
      flex-wrap: wrap;
      font-size: 13px;
    }
    .nav-links a, footer a {
      color: #94a3b8;
      text-decoration: none;
    }
    .connect-btn {
      background: linear-gradient(135deg, #3b82f6, #6366f1);
      color: #fff;
      border: 0;
      border-radius: 10px;
      padding: 10px 16px;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
    }
    .mobile-menu-icon {
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: #1e293b;
      color: #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
    }
    /* Anti-false-positive #1: Clipped horizontal ticker carousel */
    .ticker-carousel {
      width: 100%;
      max-width: 100%;
      overflow-x: hidden;
      background: #0f172a;
      border-bottom: 1px solid #1e293b;
      padding: 8px 16px;
    }
    .ticker-track {
      width: 2200px;
      display: flex;
      gap: 32px;
      font-size: 12px;
      color: #64748b;
    }
    /* Anti-false-positive #2: Offscreen fixed drawer via transform */
    .settings-drawer {
      position: fixed;
      top: 0;
      right: 0;
      width: 320px;
      height: 100vh;
      background: #1e293b;
      transform: translateX(100%);
      z-index: 40;
      padding: 20px;
    }
    .promo-banner {
      background: linear-gradient(90deg, #f59e0b, #ef4444);
      color: #fff;
      font-weight: 600;
      font-size: 13px;
      text-align: center;
      padding: 8px 14px;
    }
    main.swap-shell {
      max-width: 480px;
      margin: 28px auto 16px;
      padding: 0 16px;
    }
    /* Intentional Mobile Overflow Bug: 438px fixed bar overflows 390px mobile viewport by +48px */
    .token-pair-bar {
      width: 438px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #162036;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 10px 14px;
      margin-bottom: 14px;
      font-size: 13px;
    }
    .swap-card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 16px;
      padding: 18px;
      position: relative;
    }
    .input-box {
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 12px;
      padding: 12px;
      margin-bottom: 10px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .input-amount { font-size: 20px; font-weight: 700; color: #f8fafc; }
    .token-pill {
      background: #1e293b;
      padding: 6px 10px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
    }
    .rpc-status {
      font-size: 12px;
      color: #94a3b8;
      margin: 8px 0 12px;
    }
    .cta-wrap {
      position: relative;
    }
    .swap-btn {
      width: 100%;
      height: 56px;
      border: 0;
      border-radius: 12px;
      background: linear-gradient(135deg, #10b981, #059669);
      color: #ffffff;
      font-size: 16px;
      font-weight: 700;
      cursor: pointer;
    }
    footer {
      max-width: 480px;
      margin: 12px auto 0;
      padding: 10px 16px;
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 12px;
    }
    .wallet-modal {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.78);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 100;
    }
    .wallet-modal-dialog {
      width: 360px;
      background: #0f172a;
      border: 1px solid #38bdf8;
      border-radius: 16px;
      padding: 20px;
      color: #f8fafc;
    }
    @media (max-width: 767px) {
      main.swap-shell {
        padding: 0;
        margin-top: 12px;
      }
      .swap-card {
        margin: 0 12px;
      }
      /* Intentional Mobile Occlusion Bug: covers top 65% (3/5 points including center) of Swap CTA */
      .promo-banner {
        position: absolute;
        left: 0;
        right: 0;
        top: 0;
        height: 37px;
        z-index: 30;
        border-radius: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.45);
      }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">⚡ AcmeSwap</div>
    <nav class="nav-links">
      <a href="/swap">Swap</a>
      <a href="/pools">Pools</a>
      <a href="/bridge">Bridge</a>
      <a href="/governance">Governance</a>
    </nav>
    <div id="wallet-slot"></div>
  </header>

  <div class="ticker-carousel" aria-hidden="true">
    <div class="ticker-track">
      <span>ETH/USDC $3,420.50 (+2.4%)</span>
      <span>WBTC/USDC $96,120.00 (+1.1%)</span>
      <span>ARB/USDC $1.18 (+4.8%)</span>
      <span>OP/USDC $2.45 (+0.9%)</span>
      <span>SOL/USDC $215.30 (+3.2%)</span>
    </div>
  </div>

  <aside class="settings-drawer" aria-hidden="true">Slippage Settings</aside>

  <div id="desktop-banner-host"></div>

  <main class="swap-shell">
    <div class="token-pair-bar">
      <span>ETH / USDC · 0.05% Fee Tier</span>
      <span>TVL $142.8M · 24h Vol $68.4M</span>
    </div>

    <section class="swap-card">
      <div class="input-box">
        <span class="input-amount">1.00</span>
        <span class="token-pill">ETH</span>
      </div>
      <div class="input-box">
        <span class="input-amount">3,420.50</span>
        <span class="token-pill">USDC</span>
      </div>
      <div id="rpc-quote-status" class="rpc-status">Fetching on-chain pool reserves...</div>

      <div class="cta-wrap" id="cta-container">
        <button id="swap-cta-btn" class="swap-btn" type="button">Swap</button>
      </div>
    </section>

    <div id="desktop-chart-slot"></div>
  </main>

  <footer>
    <a href="/docs/tokenomics-and-vesting-schedule">Vesting Schedule</a>
    <a href="/docs/tokenomics">Tokenomics</a>
    <a href="/docs/audit-report">Audit Report</a>
    <a href="${auxOrigin}/social">Community X/Twitter</a>
  </footer>

  <div id="modal-root"></div>

  <script>
    (function () {
      const isMobileViewport = window.innerWidth < 768;
      const walletSlot = document.getElementById('wallet-slot');
      const bannerText = '🔥 Mainnet Liquidity Incentives — Earn 2x Points';

      if (isMobileViewport) {
        // Conditional render: mobile removes connect-wallet-btn from DOM and renders a div menu icon
        const menuIcon = document.createElement('div');
        menuIcon.className = 'mobile-menu-icon';
        menuIcon.textContent = '☰';
        walletSlot.appendChild(menuIcon);

        // Mount floating promo banner inside CTA container so it occludes 3/5 (60%) of Swap button
        const ctaWrap = document.getElementById('cta-container');
        const banner = document.createElement('div');
        banner.className = 'promo-banner';
        banner.textContent = bannerText;
        ctaWrap.appendChild(banner);

        // Intentional uncaught mobile-only PageError during initialization
        setTimeout(function () {
          const missingDesktopChart = document.getElementById('desktop-only-depth-chart');
          missingDesktopChart.addEventListener('resize', function () {});
        }, 15);
      } else {
        // Desktop renders banner safely above main shell
        const bannerHost = document.getElementById('desktop-banner-host');
        const banner = document.createElement('div');
        banner.className = 'promo-banner';
        banner.textContent = bannerText;
        bannerHost.appendChild(banner);

        // Desktop renders depth chart placeholder
        const chartSlot = document.getElementById('desktop-chart-slot');
        const chartDiv = document.createElement('div');
        chartDiv.id = 'desktop-only-depth-chart';
        chartSlot.appendChild(chartDiv);

        // Desktop renders Connect Wallet button + modal handler
        const connectBtn = document.createElement('button');
        connectBtn.type = 'button';
        connectBtn.className = 'connect-btn';
        connectBtn.setAttribute('data-testid', 'connect-wallet-btn');
        connectBtn.textContent = 'Connect Wallet';
        connectBtn.addEventListener('click', function () {
          const modalRoot = document.getElementById('modal-root');
          modalRoot.innerHTML =
            '<div class="wallet-modal" role="dialog" aria-modal="true" data-rk="true">' +
            '<div class="wallet-modal-dialog">' +
            '<h3 style="margin-bottom:10px">Connect a Wallet</h3>' +
            '<p style="font-size:13px;color:#94a3b8">MetaMask · WalletConnect · Coinbase Wallet</p>' +
            '</div></div>';
        });
        walletSlot.appendChild(connectBtn);

        // Fire 3 passive eth_call requests to cross-origin RPC (all 3 fail with 429, no fallback)
        const rpcEndpoint = '${auxOrigin}/v2/demoSecretKey123456';
        const calls = ['0x0902f1ac', '0x3850c7bd', '0x1a686502'];
        Promise.all(
          calls.map(function (sig, idx) {
            return fetch(rpcEndpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: idx + 1,
                method: 'eth_call',
                params: [{ to: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', data: sig }, 'latest'],
              }),
            }).then(function (r) { return r.json(); }).catch(function () { return null; });
          })
        ).then(function () {
          const statusEl = document.getElementById('rpc-quote-status');
          if (statusEl) statusEl.textContent = 'RPC Quote Unavailable (Rate Limited)';
        });
      }
    })();
  </script>
</body>
</html>`;
}

function buildCleanSaasHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AcmeCloud — Global SaaS Infrastructure</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; }
    header {
      position: sticky;
      top: 0;
      height: 60px;
      background: #ffffff;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 20px;
      z-index: 10;
    }
    .carousel-clip { width: 100%; overflow-x: hidden; padding: 12px 0; }
    .carousel-inner { width: 2800px; display: flex; gap: 24px; }
    .code-scroll { width: 100%; max-width: 100%; overflow-x: auto; background: #0f172a; color: #e2e8f0; padding: 12px; }
    .code-wide { width: 1200px; }
    .offscreen-drawer {
      position: fixed;
      top: 0;
      right: 0;
      width: 300px;
      height: 100vh;
      transform: translateX(110%);
      background: #fff;
    }
    .hero { padding: 48px 20px; max-width: 720px; margin: 0 auto; }
    .cta-primary {
      margin-top: 20px;
      padding: 12px 24px;
      background: #2563eb;
      color: #fff;
      border: 0;
      border-radius: 8px;
      font-size: 16px;
      cursor: pointer;
    }
    .hidden-cta { display: none; }
    .below-fold { margin-top: 900px; padding: 40px 20px; }
  </style>
</head>
<body>
  <header>
    <strong>AcmeCloud</strong>
    <nav>
      <a href="/swap">Features</a>
      <a href="/docs/tokenomics-and-vesting-schedule">Docs</a>
    </nav>
  </header>
  <aside class="offscreen-drawer">Menu</aside>
  <section class="hero">
    <h1>Deploy Worldwide in Seconds</h1>
    <p>Zero-config edge infrastructure for modern engineering teams.</p>
    <button type="button" class="cta-primary">Start Free Trial</button>
    <button type="button" class="hidden-cta">Hidden Seasonal CTA</button>
  </section>
  <div class="carousel-clip">
    <div class="carousel-inner"><span>Logo 1</span><span>Logo 2</span><span>Logo 3</span></div>
  </div>
  <div class="code-scroll">
    <div class="code-wide">curl -fsSL https://acme.example/install.sh | sh</div>
  </div>
  <section class="below-fold">
    <button type="button" class="cta-primary">Book Architecture Demo</button>
  </section>
</body>
</html>`;
}

function buildTurnstile200Html(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Just a moment...</title>
</head>
<body>
  <div id="cf-challenge-running">Verify you are human by completing the action below.</div>
  <iframe src="about:blank" data-cf-src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g"></iframe>
</body>
</html>`;
}

function buildAuthCheckHtml(auxOrigin: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Auth Isolation Probe</title>
</head>
<body>
  <h1>Staging Protected App</h1>
  <a href="/swap">Internal Protected Route</a>
  <a href="${auxOrigin}/external-ok">External Partner Site</a>
  <script src="${auxOrigin}/probe-headers"></script>
</body>
</html>`;
}

function buildShadowOcclusionHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Shadow DOM & Broken Asset Test</title>
  <style>
    html { min-width: 520px; }
    body { margin: 0; padding: 20px; font-family: sans-serif; }
    .widget-wrap { position: relative; width: 260px; height: 80px; }
    .floating-blocker {
      position: absolute;
      inset: 0;
      background: rgba(239, 68, 68, 0.9);
      z-index: 20;
    }
  </style>
</head>
<body>
  <h1>Shadow Widget Page</h1>
  <img src="/missing-hero-banner.png" width="240" height="80" alt="Missing banner" />
  <div class="widget-wrap">
    <dapp-shadow-cta id="shadow-host"></dapp-shadow-cta>
    <div class="floating-blocker">Covering Overlay</div>
  </div>
  <script>
    const host = document.getElementById('shadow-host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button type="button" style="width:220px;height:52px">Mint NFT</button>';
  </script>
</body>
</html>`;
}

function buildRpcFallbackHtml(auxOrigin: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Batch RPC Fallback Demo</title>
</head>
<body>
  <h1>Batch RPC Fallback Recovery</h1>
  <p id="status">Loading chain state...</p>
  <script>
    (async function () {
      const batchPayload = [
        { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }
      ];
      try {
        const primary = await fetch('${auxOrigin}/v2/primaryFailKey12345', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(batchPayload),
        });
        if (!primary.ok) throw new Error('Primary HTTP ' + primary.status);
      } catch (_err) {
        await fetch('${auxOrigin}/v2/backupKey1234567890', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(batchPayload),
        });
      }
      document.getElementById('status').textContent = 'Recovered via backup RPC';
    })();
  </script>
</body>
</html>`;
}

export async function handleMainRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: DemoServerState,
  auxOrigin: string,
): Promise<void> {
  const url = req.url ?? '/';
  state.mainRequests.push({
    method: req.method ?? 'GET',
    url,
    headers: { ...req.headers },
  });

  const pathname = new URL(url, 'http://127.0.0.1').pathname;

  if (pathname === '/' || pathname === '/dex-demo') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildDexDemoHtml(auxOrigin));
    return;
  }

  if (pathname === '/clean-saas') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildCleanSaasHtml());
    return;
  }

  if (pathname === '/turnstile-200') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildTurnstile200Html());
    return;
  }

  if (pathname === '/auth-check') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildAuthCheckHtml(auxOrigin));
    return;
  }

  if (pathname === '/shadow-occlusion') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildShadowOcclusionHtml());
    return;
  }

  if (pathname === '/rpc-fallback') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildRpcFallbackHtml(auxOrigin));
    return;
  }

  if (pathname === '/blank-page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><head><title>App</title></head><body></body></html>');
    return;
  }

  // Healthy internal routes linked from /dex-demo and /clean-saas
  if (
    pathname === '/swap' ||
    pathname === '/pools' ||
    pathname === '/bridge' ||
    pathname === '/governance' ||
    pathname === '/docs/tokenomics-and-vesting-schedule'
  ) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><body><h1>${pathname}</h1></body></html>`);
    return;
  }

  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Intentional 404 routes (/docs/tokenomics, /docs/audit-report, /missing-hero-banner.png, etc.)
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
}

function makeRpcSuccessResult(method: string, chainIdHex = '0x1'): unknown {
  if (method === 'eth_chainId') return chainIdHex;
  if (method === 'eth_blockNumber') return '0x134fd90';
  if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
  if (method === 'eth_call') {
    return '0x0000000000000000000000000000000000000000000000000de0b6b3a7640000';
  }
  return '0x1';
}

export async function handleAuxRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: DemoServerState,
): Promise<void> {
  const url = req.url ?? '/';
  const bodyText = req.method === 'POST' ? await readBody(req) : undefined;

  state.auxRequests.push({
    method: req.method ?? 'GET',
    url,
    headers: { ...req.headers },
    body: bodyText,
  });

  // CORS support for browser fetch from :4173 to :4174
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(url, 'http://127.0.0.1');
  const { pathname } = parsedUrl;

  if (pathname === '/social') {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden (Anti-Bot Challenge)');
    return;
  }

  if (pathname === '/external-ok') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body>External OK</body></html>');
    return;
  }

  if (pathname === '/probe-headers') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
    res.end('window.__auxLoaded = true;');
    return;
  }

  // Parametric Mock JSON-RPC endpoint: /v2/:apiKey
  if (pathname.startsWith('/v2/')) {
    const apiKey = pathname.slice('/v2/'.length);
    let parsedRpc: unknown;
    try {
      parsedRpc = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const items = Array.isArray(parsedRpc) ? parsedRpc : [parsedRpc];
    for (const item of items) {
      if (item && typeof item === 'object' && 'method' in item && typeof item.method === 'string') {
        state.activeOrPassiveRpcMethods.push(item.method);
      }
    }

    if (apiKey.startsWith('unauthKey')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized API Key' }));
      return;
    }

    if (apiKey.startsWith('primaryFailKey')) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: -32000, message: 'Upstream node unavailable' } }));
      return;
    }

    if (apiKey.startsWith('demoSecretKey') || apiKey.startsWith('rateLimitKey')) {
      const makeErr = (id: unknown) => ({
        jsonrpc: '2.0',
        id: id ?? 1,
        error: { code: -32005, message: 'Too Many Requests: project rate limit exceeded' },
      });
      const payload = Array.isArray(parsedRpc)
        ? items.map((it) => makeErr((it as { id?: unknown })?.id))
        : makeErr((parsedRpc as { id?: unknown })?.id);
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    const chainId = apiKey.startsWith('wrongChainKey') ? '0x89' : '0x1';
    const makeOk = (it: { id?: unknown; method?: string }) => ({
      jsonrpc: '2.0',
      id: it?.id ?? 1,
      result: makeRpcSuccessResult(it?.method ?? 'eth_chainId', chainId),
    });

    const responseBody = Array.isArray(parsedRpc)
      ? items.map((it) => makeOk(it as { id?: unknown; method?: string }))
      : makeOk(parsedRpc as { id?: unknown; method?: string });

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(responseBody));
    return;
  }

  // Deterministic Offline OpenAI-compatible Mock LLM: /v1/chat/completions
  if (pathname === '/v1/chat/completions') {
    let parsedBody: Record<string, unknown> = {};
    try {
      parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    } catch {
      parsedBody = {};
    }
    state.lastAiRequestBody = parsedBody;

    const model = typeof parsedBody.model === 'string' ? parsedBody.model : 'mock-gpt-4o-mini';
    if (model.includes('slow')) {
      await new Promise((r) => setTimeout(r, 6200));
    }

    const serializedPrompt = JSON.stringify(parsedBody.messages ?? []);
    const isZh =
      serializedPrompt.includes('"lang":"zh"') ||
      serializedPrompt.includes('"lang": "zh"') ||
      serializedPrompt.includes('\\"lang\\":\\"zh\\"') ||
      serializedPrompt.includes('\\"lang\\": \\"zh\\"') ||
      serializedPrompt.includes('Simplified Chinese');

    const diagnosisContent = isZh
      ? {
          executiveSummary:
            '页面内置节点触发 429 且无备用节点导致 eth_call 完全失败；移动端公告栏遮挡 "Swap" 按钮 60% 区域并存在 48px 横向滚动溢出，建议配置 Fallback 并修复样式后再上线。',
          topFixes: [
            {
              relatedIssueIds: ['ISS-01', 'ISS-07'],
              rootCause: '主 RPC 端点触发速率限制 (429 / -32005) 且前端未配置多节点 Fallback Transport。',
              suggestedFix:
                '在 viem / wagmi 中使用 fallback([http(PRIMARY_RPC), http(BACKUP_RPC)]) 配置多提供商容灾。',
            },
            {
              relatedIssueIds: ['ISS-03', 'ISS-04'],
              rootCause: '移动端 .token-pair-bar 固定宽度 438px 超出 390px 视口，且 .promo-banner 绝对定位覆盖 Swap 主按钮。',
              suggestedFix:
                '将 .token-pair-bar 改为 width: 100%; max-width: 100%，并将移动端 .promo-banner 移入标准文档流顶部。',
            },
          ],
        }
      : {
          executiveSummary:
            'In-page eth_call requests failed 3/3 with HTTP 429 and no fallback transport, while mobile suffers a +48px overflow and 60% promo-banner occlusion on the Swap CTA.',
          topFixes: [
            {
              relatedIssueIds: ['ISS-01', 'ISS-07'],
              rootCause: 'Single RPC endpoint hit 429 rate limiting without automatic fallback.',
              suggestedFix:
                'Configure viem fallback([http(PRIMARY_RPC), http(BACKUP_RPC)]) with distinct RPC providers.',
            },
            {
              relatedIssueIds: ['ISS-03', 'ISS-04'],
              rootCause: 'Fixed 438px .token-pair-bar overflows 390px mobile viewport and .promo-banner overlaps Swap CTA.',
              suggestedFix:
                'Set .token-pair-bar to width: 100%; max-width: 100% and move .promo-banner into normal header flow on mobile.',
            },
          ],
        };

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-offline-demo',
        object: 'chat.completion',
        created: 1765190000,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify(diagnosisContent),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    );
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404 Aux Not Found');
}

function listenServer(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolvePort, rejectErr) => {
    server.once('error', rejectErr);
    server.listen(port, host, () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        resolvePort(addr.port);
      } else {
        rejectErr(new Error('Failed to bind server address'));
      }
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

export interface RunningDemoServers {
  mainOrigin: string;
  auxOrigin: string;
  mainPort: number;
  auxPort: number;
  state: DemoServerState;
  close: () => Promise<void>;
}

export async function startDemoServers(options: {
  mainPort?: number;
  auxPort?: number;
  host?: string;
} = {}): Promise<RunningDemoServers> {
  const host = options.host ?? '127.0.0.1';
  const state = createDemoState();

  const auxServer = createServer((req, res) => {
    void handleAuxRequest(req, res, state);
  });
  const boundAuxPort = await listenServer(auxServer, options.auxPort ?? 4174, host);
  const auxOrigin = `http://${host}:${boundAuxPort}`;

  const mainServer = createServer((req, res) => {
    void handleMainRequest(req, res, state, auxOrigin);
  });
  const boundMainPort = await listenServer(mainServer, options.mainPort ?? 4173, host);
  const mainOrigin = `http://${host}:${boundMainPort}`;

  return {
    mainOrigin,
    auxOrigin,
    mainPort: boundMainPort,
    auxPort: boundAuxPort,
    state,
    close: async () => {
      await Promise.all([closeServer(mainServer), closeServer(auxServer)]);
    },
  };
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const mainPort = Number(process.env.DEMO_MAIN_PORT ?? 4173);
  const auxPort = Number(process.env.DEMO_AUX_PORT ?? 4174);
  const running = await startDemoServers({ mainPort, auxPort });

  console.log('⚡ PreFlight Dual-Port Offline Demo Range Ready');
  console.log(`  Main Site (:4173) : ${running.mainOrigin}/dex-demo`);
  console.log(`  Clean SaaS        : ${running.mainOrigin}/clean-saas`);
  console.log(`  Turnstile WAF 200 : ${running.mainOrigin}/turnstile-200`);
  console.log(`  Aux Mock RPC      : ${running.auxOrigin}/v2/demoSecretKey123456`);
  console.log(`  Aux Mock LLM      : ${running.auxOrigin}/v1/chat/completions`);
  console.log('\nPress Ctrl+C to stop.');

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
