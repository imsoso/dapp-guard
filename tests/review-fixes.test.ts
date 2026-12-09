import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { buildSingleCheckTarget } from '../src/config/loader.js';
import { createIsolatedViewportContext, launchSharedBrowser } from '../src/core/browser.js';
import { inspectTarget } from '../src/core/runner.js';
import { scanExtractedLinks } from '../src/detectors/links.js';
import { PassiveWeb3Aggregator, probeWalletAcrossViewports } from '../src/detectors/web3.js';
import { maskTargetHost, redactText } from '../src/utils/redact.js';

describe('Code Review P0 / P1 / P2 comprehensive regression suite', () => {
  let browser: Browser;
  let tempDir: string;

  beforeAll(async () => {
    browser = await launchSharedBrowser();
    tempDir = await mkdtemp(join(tmpdir(), 'preflight-review-fixes-'));
  });

  afterAll(async () => {
    await browser?.close();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('P0-1: executes CLI properly when invoked through single or chained symlinks (npx / npm global bin)', async () => {
    const distCli = resolve('dist/cli.js');
    const hop1 = join(tempDir, 'preflight-bin-hop1');
    const hop2 = join(tempDir, 'preflight');
    await symlink(distCli, hop1);
    await symlink(hop1, hop2);

    const verRes = spawnSync(process.execPath, [hop2, '--version'], { encoding: 'utf8' });
    expect(verRes.status).toBe(0);
    expect(verRes.stdout.trim()).toBe('1.0.1');

    // Conflicting flags via symlink must exit 1 (never silent exit 0!)
    const errRes = spawnSync(
      process.execPath,
      [hop2, 'check', 'https://example.com', '--no-ai', '--ai-vision'],
      { encoding: 'utf8' },
    );
    expect(errRes.status).toBe(1);
    expect(errRes.stderr).toContain('--no-ai');
  });

  it('P0-2: strips custom extraHTTPHeaders & Basic Auth when a same-origin link or browser subresource 302-redirects cross-origin', async () => {
    // 1) Link scanner hop-by-hop manual redirect test
    const recordedLinkCalls: Array<{ url: string; headers: Record<string, string> }> = [];

    const linkReport = await scanExtractedLinks({
      targetUrl: 'https://staging.acme.io/app',
      sourceViewport: 'desktop',
      candidates: [
        { url: 'https://staging.acme.io/discord', text: 'Discord Redirect' },
      ],
      auth: {
        extraHTTPHeaders: {
          'x-preflight-bypass': 'SUPER_SECRET_BYPASS_TOKEN',
        },
        httpCredentials: {
          username: 'staging',
          password: 'secretPassword',
        },
      },
      fetchFn: async (input, init) => {
        const u = String(input);
        const hdrs = { ...((init?.headers as Record<string, string>) ?? {}) };
        recordedLinkCalls.push({ url: u, headers: hdrs });

        if (u === 'https://staging.acme.io/discord') {
          return new Response(null, {
            status: 302,
            headers: { location: '/out/community' }, // Hop 1: same-origin relative redirect
          });
        }
        if (u === 'https://staging.acme.io/out/community') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://discord.gg/acme-invite' }, // Hop 2: cross-origin redirect!
          });
        }
        return new Response('Welcome', { status: 200 });
      },
    });

    expect(linkReport.deadLinks).toHaveLength(0);
    expect(recordedLinkCalls).toHaveLength(3);
    // Same-origin hops carry auth
    expect(recordedLinkCalls[0]?.headers['x-preflight-bypass']).toBe('SUPER_SECRET_BYPASS_TOKEN');
    expect(recordedLinkCalls[0]?.headers['authorization']).toMatch(/^Basic /);
    expect(recordedLinkCalls[1]?.headers['x-preflight-bypass']).toBe('SUPER_SECRET_BYPASS_TOKEN');
    // Cross-origin redirect target MUST receive 0% auth headers!
    expect(recordedLinkCalls[2]?.url).toBe('https://discord.gg/acme-invite');
    expect(recordedLinkCalls[2]?.headers['x-preflight-bypass']).toBeUndefined();
    expect(recordedLinkCalls[2]?.headers['authorization']).toBeUndefined();

    // 2) Browser context.route subresource 302 cross-origin redirect test
    const browserObservedHeaders: Record<string, Record<string, string>> = {};
    const ctx = await createIsolatedViewportContext(
      browser,
      'http://127.0.0.1:4173/app',
      { name: 'desktop', width: 1280, height: 800, isMobile: false },
      { extraHTTPHeaders: { 'x-preflight-bypass': 'BROWSER_BYPASS_SECRET' } },
    );

    // Mount lowest-priority transport route first? Wait: Playwright routes run LIFO, so register a page-level route
    // (page.route runs AFTER context.route only? No: page.route runs BEFORE context.route! To observe AFTER context.route,
    // use context.on('request') OR build a context with transport registered before installSameOriginAuthRouting).
    await ctx.close();

    const rawCtx = await browser.newContext();
    await rawCtx.route('**/*', async (route) => {
      const u = route.request().url();
      browserObservedHeaders[u] = route.request().headers();
      if (u === 'http://127.0.0.1:4173/app') {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<script src="http://127.0.0.1:4173/jump-external.js"></script>',
        });
      } else if (u === 'http://127.0.0.1:4173/jump-external.js') {
        await route.fulfill({
          status: 302,
          headers: { location: 'http://127.0.0.1:4174/final-sdk.js' },
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: 'window.__ok = 1;',
        });
      }
    });
    const { installSameOriginAuthRouting } = await import('../src/core/browser.js');
    await installSameOriginAuthRouting(rawCtx, 'http://127.0.0.1:4173/app', {
      'x-preflight-bypass': 'BROWSER_BYPASS_SECRET',
    });

    const p = await rawCtx.newPage();
    await p.goto('http://127.0.0.1:4173/app', { waitUntil: 'networkidle' });
    expect(browserObservedHeaders['http://127.0.0.1:4173/jump-external.js']?.['x-preflight-bypass']).toBe(
      'BROWSER_BYPASS_SECRET',
    );
    expect(
      browserObservedHeaders['http://127.0.0.1:4174/final-sdk.js']?.['x-preflight-bypass'],
    ).toBeUndefined();
    await rawCtx.close();
  });

  it('P1-3: isolates passive RPC fallback per viewport, requires jsonrpc:"2.0", and respects ignoreUrlPatterns', async () => {
    const agg = new PassiveWeb3Aggregator();

    const deskCtx = await browser.newContext();
    const mobCtx = await browser.newContext();

    for (const c of [deskCtx, mobCtx]) {
      await c.route('**/*', async (route) => {
        const u = route.request().url();
        if (u.endsWith('/page-desk')) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<script>
              // Valid JSON-RPC 2.0 success on desktop
              fetch('http://127.0.0.1:4174/rpc-ok', {
                method: 'POST',
                headers: {'content-type':'application/json'},
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [] })
              });
              // Non-JSON-RPC REST POST with "method" property -> MUST BE IGNORED!
              fetch('http://127.0.0.1:4174/analytics', {
                method: 'POST',
                headers: {'content-type':'application/json'},
                body: JSON.stringify({ method: 'track_pageview', path: '/swap' })
              });
              // Ignored URL pattern -> MUST BE IGNORED!
              fetch('http://127.0.0.1:4174/sentry-rpc', {
                method: 'POST',
                headers: {'content-type':'application/json'},
                body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'eth_chainId', params: [] })
              });
            </script>`,
          });
        } else if (u.endsWith('/page-mob')) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<script>
              // Persistent failure on mobile without fallback!
              fetch('http://127.0.0.1:4174/rpc-fail', {
                method: 'POST',
                headers: {'content-type':'application/json'},
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [] })
              });
            </script>`,
          });
        } else if (u.endsWith('/rpc-ok')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1234' }),
          });
        } else {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: -32000, message: 'Down' } }),
          });
        }
      });
    }

    const deskPage = await deskCtx.newPage();
    const mobPage = await mobCtx.newPage();
    agg.attachToPage(deskPage, { viewportName: 'desktop', ignoreUrlPatterns: ['sentry-rpc'] });
    agg.attachToPage(mobPage, { viewportName: 'mobile', ignoreUrlPatterns: ['sentry-rpc'] });

    await deskPage.goto('http://127.0.0.1:4173/page-desk', { waitUntil: 'networkidle' });
    await mobPage.goto('http://127.0.0.1:4173/page-mob', { waitUntil: 'networkidle' });
    await agg.flush();

    const summary = agg.summarize();
    // Only eth_call recorded (track_pageview without jsonrpc:"2.0" and ignored sentry-rpc excluded!)
    expect(summary.groups).toHaveLength(1);
    expect(summary.groups[0]?.method).toBe('eth_call');
    expect(summary.groups[0]?.totalCalls).toBe(2);
    expect(summary.groups[0]?.failedCalls).toBe(1);
    // Desktop's success MUST NOT mask Mobile's unrecovered failure!
    expect(summary.groups[0]?.recoveredByFallback).toBe(false);

    await deskCtx.close();
    await mobCtx.close();
  });

  it('P1-4 & P1-5: ignores pre-existing visible [role="dialog"] cookie banners and preserves partial results on timeout', async () => {
    const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const deskPage = await deskCtx.newPage();
    const mobPage = await mobCtx.newPage();

    // Desktop: has pre-existing cookie dialog AND working Connect Wallet button that opens a NEW dialog
    await deskPage.setContent(`
      <div role="dialog" id="cookie-banner" style="width:320px;height:120px;">We value your privacy</div>
      <button id="cw" onclick="const d=document.createElement('div');d.setAttribute('role','dialog');d.style.cssText='width:300px;height:220px';d.textContent='Select Wallet';document.body.appendChild(d);">Connect Wallet</button>
    `);

    // Mobile: ALSO has pre-existing cookie dialog, but broken Connect Wallet button that opens NOTHING!
    await mobPage.setContent(`
      <div role="dialog" id="cookie-banner" style="width:320px;height:120px;">We value your privacy</div>
      <button id="cw">Connect Wallet</button>
    `);

    const outcome = await probeWalletAcrossViewports(
      [
        { viewportName: 'desktop', page: deskPage },
        { viewportName: 'mobile', page: mobPage },
      ],
      {
        enabled: true,
        expectedWalletModalSelectors: ['[role="dialog"]'],
        rpcEndpoints: [],
      },
      {
        ignoreConsolePatterns: [],
        modalWaitMs: 900,
        budgetMs: 650, // Tighter than modalWaitMs (900ms) -> Desktop finishes immediately, Mobile hits budget timeout!
      },
    );

    // Desktop succeeded and is preserved; Mobile did NOT false-pass on #cookie-banner AND recorded failed timeout!
    expect(outcome.walletProbes.desktop?.status).toBe('passed');
    expect(outcome.walletProbes.desktop?.modalDetected).toBe(true);
    expect(outcome.walletProbes.mobile?.status).toBe('failed');
    expect(outcome.walletProbes.mobile?.modalDetected).toBe(false);
    expect(outcome.walletProbes.mobile?.notes).toMatch(/timed out|No new wallet modal/i);

    await deskCtx.close();
    await mobCtx.close();
  });

  it('P1-6 & P1-7: isolates broken storageStatePath context errors, batch target errors, and enforces global collectionBudgetMs', async () => {
    // 1) Broken storageStatePath inside inspectTarget does not throw or crash -> yields P0 BLOCK
    const badAuthTarget = buildSingleCheckTarget('http://127.0.0.1:4173/dex-demo', {
      web3Enabled: false,
    });
    badAuthTarget.auth = {
      storageStatePath: join(tempDir, 'missing-storage-state.json'),
    };

    const badRes = await inspectTarget(badAuthTarget, {
      browser,
      stabilizeWaitMs: 50,
    });
    expect(badRes.report.verdict).toBe('BLOCK');
    expect(badRes.report.counts.P0).toBe(2);
    expect(badRes.report.viewports.desktop?.status).toBe('error');

    // 2) Batch `run` mode isolates both broken storageStatePath AND unexpected target-level exceptions
    //    while preserving healthy sibling targets in report.json
    const batchConfigPath = join(tempDir, 'batch-targets.json');
    const batchOutDir = join(tempDir, 'batch-out');
    await writeFile(
      batchConfigPath,
      JSON.stringify({
        targets: [
          {
            id: 'broken-state-target',
            name: 'Broken State Target',
            url: 'http://127.0.0.1:4173/broken-state',
            type: 'saas',
            auth: { storageStatePath: './does-not-exist-state.json' },
          },
          {
            id: 'crashing-hook-target',
            name: 'Crashing Hook Target',
            url: 'http://127.0.0.1:4173/crash-hook',
            type: 'saas',
          },
          {
            id: 'healthy-target',
            name: 'Healthy SaaS Target',
            url: 'http://127.0.0.1:4173/clean-saas',
            type: 'saas',
          },
        ],
      }),
      'utf8',
    );

    let hookCalls = 0;
    const code = await runCli(
      ['node', 'preflight', 'run', '-c', batchConfigPath, '-o', batchOutDir, '--no-ai', '--concurrency', '1'],
      {
        stabilizeWaitMs: 50,
        fetchFn: async () => new Response('ok', { status: 200 }),
        beforeContextAuthRoute: async (ctx) => {
          hookCalls++;
          // First 2 context creations fail inside browser.newContext(storageState);
          // Next target ('crashing-hook-target') reaches beforeContextAuthRoute on hookCalls === 1 -> throw fatal error!
          if (hookCalls <= 2) {
            throw new Error('Simulated unexpected hook failure');
          }
          await ctx.route('**/*', async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'text/html',
              body: '<html><body><h1>Healthy SaaS</h1><button>Start</button></body></html>',
            });
          });
        },
        log: () => {},
      },
    );
    expect(code).toBe(0);
    const persistedBatch = JSON.parse(await readFile(join(batchOutDir, 'report.json'), 'utf8'));
    expect(persistedBatch.targets).toHaveLength(3);
    expect(persistedBatch.targets[0].targetId).toBe('broken-state-target');
    expect(persistedBatch.targets[0].verdict).toBe('BLOCK');
    expect(persistedBatch.targets[1].targetId).toBe('crashing-hook-target');
    expect(persistedBatch.targets[1].verdict).toBe('BLOCK');
    expect(persistedBatch.targets[2].targetId).toBe('healthy-target');
    expect(persistedBatch.targets[2].verdict).toBe('PASS');
    expect(persistedBatch.targets[2].score).toBe(100);

    // 3) Global collectionBudgetMs ceiling bounds slow navigation + RPC + links strictly
    const slowTarget = buildSingleCheckTarget('http://127.0.0.1:4173/slow', {
      timeoutMs: 15000,
      extraRpcUrls: ['http://127.0.0.1:4174/slow-rpc'],
    });
    const t0 = Date.now();
    const slowRes = await inspectTarget(slowTarget, {
      browser,
      collectionBudgetMs: 900,
      fetchFn: async (_u, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            rej(e);
          });
        }),
      beforeContextAuthRoute: async (ctx) => {
        await ctx.route('**/*', async () => {
          // Intentionally never respond until context closes at collectionBudgetMs
        });
      },
    });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(2600);
    expect(slowRes.report.verdict).toBe('BLOCK');
  });

  it('P2-8: retries transient same-origin ECONNRESET once, grades persistent network errors as NETWORK_ERROR dead_link, and records same-origin 401/403 in unverifiedLinks', async () => {
    const callCounts: Record<string, number> = {};
    const res = await scanExtractedLinks({
      targetUrl: 'https://app.acme.io/',
      sourceViewport: 'desktop',
      candidates: [
        { url: 'https://app.acme.io/transient-reset', text: 'Flaky Socket' },
        { url: 'https://app.acme.io/econnrefused', text: 'Broken Upstream' },
        { url: 'https://app.acme.io/admin', text: 'Admin Gated' },
        { url: 'https://app.acme.io/forbidden', text: 'WAF Gated' },
      ],
      fetchFn: async (input) => {
        const u = String(input);
        callCounts[u] = (callCounts[u] ?? 0) + 1;
        if (u.endsWith('/transient-reset')) {
          if (callCounts[u] === 1) {
            throw new TypeError('fetch failed: read ECONNRESET');
          }
          return new Response('Recovered OK', { status: 200 });
        }
        if (u.endsWith('/econnrefused')) {
          throw new TypeError('fetch failed: ECONNREFUSED');
        }
        if (u.endsWith('/admin')) {
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response('Forbidden', { status: 403 });
      },
    });

    // Both transient-reset (recovered on 2nd attempt) and econnrefused (failed 2/2) were retried once
    expect(callCounts['https://app.acme.io/transient-reset']).toBe(2);
    expect(callCounts['https://app.acme.io/econnrefused']).toBe(2);
    expect(res.truncatedCount).toBe(0);
    expect(res.deadLinks).toEqual([
      {
        redactedUrl: 'https://app.acme.io/econnrefused',
        status: 'NETWORK_ERROR',
        text: 'Broken Upstream',
      },
    ]);
    expect(res.unverifiedLinks).toEqual([
      { redactedUrl: 'https://app.acme.io/admin', status: 401, text: 'Admin Gated' },
      { redactedUrl: 'https://app.acme.io/forbidden', status: 403, text: 'WAF Gated' },
    ]);
  });

  it('P2-9 & P2-10: redacts key-value & scheme-less RPC secrets in redactText and avoids over-masking *.vercel.app in maskTargetHost', () => {
    const rawLog = [
      'Headers: x-api-key: sk_live_9988776655, x-preflight-bypass=byPassTok9911',
      'Payload: {"apiKey":"alch_secret_12345678","client_secret":"topSecretVal","password":"myPassword123"}',
      'RPC error on 127.0.0.1:4174/v2/demoSecretKey123456 and my-node.quiknode.pro/0123456789abcdef01234567',
      'Normal swap info: token: ETH, route acme.io/api/swap-quote',
    ].join('\n');

    const redacted = redactText(rawLog);
    expect(redacted).not.toContain('sk_live_9988776655');
    expect(redacted).not.toContain('byPassTok9911');
    expect(redacted).not.toContain('alch_secret_12345678');
    expect(redacted).not.toContain('topSecretVal');
    expect(redacted).not.toContain('myPassword123');
    expect(redacted).not.toContain('demoSecretKey123456');
    expect(redacted).not.toContain('my-node.quiknode.pro');
    expect(redacted).toContain('127.0.0.1:4174/v2/<REDACTED>');
    expect(redacted).toContain('<REDACTED>.quiknode.pro/<REDACTED>');
    // Preserves short ERC-20 symbol & semantic path
    expect(redacted).toContain('token: ETH');
    expect(redacted).toContain('acme.io/api/swap-quote');

    // Multi-tenant hosting suffix test (vercel.app / pages.dev)
    const msg =
      'Target my-dapp.vercel.app (and sub.my-dapp.vercel.app) loaded widget from analytics-lib.vercel.app';
    const masked3 = maskTargetHost(msg, 'https://my-dapp.vercel.app/swap');
    expect(masked3).toBe(
      'Target <TARGET_HOST> (and <TARGET_HOST>) loaded widget from analytics-lib.vercel.app',
    );

    const msg4 =
      'App app.team-x.pages.dev called api.team-x.pages.dev and cdn-other.pages.dev';
    const masked4 = maskTargetHost(msg4, 'https://app.team-x.pages.dev');
    expect(masked4).toBe('App <TARGET_HOST> called <TARGET_HOST> and cdn-other.pages.dev');
  });

  it('P2-11: rejects malformed or out-of-range --timeout and --concurrency values (e.g. 10abc)', async () => {
    const errMsgs: string[] = [];
    const code1 = await runCli(
      ['node', 'preflight', 'check', 'https://example.com', '--timeout', '1000abc'],
      { errLog: (m) => errMsgs.push(m) },
    );
    expect(code1).toBe(1);

    const code2 = await runCli(
      ['node', 'preflight', 'check', 'https://example.com', '--concurrency', '2foo'],
      { errLog: (m) => errMsgs.push(m) },
    );
    expect(code2).toBe(1);

    const code3 = await runCli(
      ['node', 'preflight', 'check', 'https://example.com', '--timeout', '18000'],
      { errLog: (m) => errMsgs.push(m) },
    );
    expect(code3).toBe(1);
    expect(errMsgs.join('\n')).toContain('--timeout');
  });
});
