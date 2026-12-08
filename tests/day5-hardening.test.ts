import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDemoState, handleAuxRequest } from '../demo/server.js';
import { buildSingleCheckTarget } from '../src/config/loader.js';
import { launchSharedBrowser } from '../src/core/browser.js';
import { inspectTarget } from '../src/core/runner.js';
import { inspectViewportLayout } from '../src/detectors/layout.js';
import { scanExtractedLinks } from '../src/detectors/links.js';
import { evaluateInPage } from '../src/utils/page-eval.js';

describe('Day 5 live-site hardening & regression guards', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchSharedBrowser();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('enforces evaluateInPage across all detectors and works under strict page CSP + tsx subprocess', async () => {
    const detectorsDir = resolve('src/detectors');
    const files = (await readdir(detectorsDir)).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const src = await readFile(join(detectorsDir, file), 'utf8');
      expect(src, `${file} must use evaluateInPage() instead of bare page.evaluate()`).not.toMatch(
        /\bpage\s*\.\s*evaluate\s*\(/,
      );
    }

    // Verify strict CSP compatibility (no browser-side eval) with inner named helper functions
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await ctx.newPage();
    await page.setContent(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'"><button id="swap-btn">Swap Now</button>`,
    );
    const label = await evaluateInPage(
      page,
      ({ id }) => {
        function readButtonText(targetId: string): string {
          return (document.getElementById(targetId)?.textContent ?? '').trim();
        }
        return readButtonText(id);
      },
      { id: 'swap-btn' },
    );
    expect(label).toBe('Swap Now');
    await ctx.close();

    // Verify actual tsx CLI subprocess startup
    const tsxBin = resolve('node_modules/.bin/tsx');
    const cliRes = spawnSync(tsxBin, ['src/cli.ts', '--version'], { encoding: 'utf8' });
    expect(cliRes.status).toBe(0);
    expect(cliRes.stdout.trim()).toBe('1.0.1');
  });

  it('filters ancestor opacity:0 drawers, pointer-events:none chevrons, 0px overflow:hidden panels, inert, and decorative illustrations', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.setContent(`<!DOCTYPE html>
      <html>
      <body style="margin:0;padding:24px;position:relative;">
        <button id="real-visible-cta" style="width:160px;height:48px;">Launch App</button>

        <!-- Closed wallet drawer with opacity:0 on ancestor while button itself has opacity:1 -->
        <div style="position:fixed;right:20px;top:80px;opacity:0;pointer-events:none;">
          <div style="opacity:1;">
            <button id="closed-drawer-btn" style="width:140px;height:48px;">Other Wallets</button>
          </div>
        </div>

        <!-- Collapsed chart timeframe bar inside width:0 overflow:hidden + inert container -->
        <div inert style="width:0;height:200px;overflow:hidden;">
          <button id="collapsed-1h" style="width:40px;height:24px;">1H</button>
          <button id="collapsed-1d" style="width:40px;height:24px;">1D</button>
        </div>

        <!-- Hover-only nav chevron with pointer-events:none -->
        <div role="button" id="hover-chevron" style="width:18px;height:18px;pointer-events:none;">Trade menu</div>

        <!-- Decorative split-pane product illustration mockup -->
        <div class="hero_illustration" style="position:relative;width:700px;height:80px;margin-top:40px;">
          <button id="mock-issue-row" style="width:680px;height:40px;">ENG-2498 Replace sync</button>
          <div style="position:absolute;right:0;top:0;width:440px;height:60px;background:#111;">Code Pane</div>
        </div>
      </body>
      </html>`);

    const res = await inspectViewportLayout(page, {
      viewportName: 'desktop',
      captureScreenshots: false,
    });

    expect(res.occludedCtas).toHaveLength(0);
    expect(res.skippedCtas).toEqual(
      expect.arrayContaining(['#closed-drawer-btn', '#collapsed-1h', '#collapsed-1d', '#hover-chevron']),
    );
    await ctx.close();
  });

  it('grades non-WAF HTTP 404 main target documents as P0 navigation_or_blank_failure (BLOCK) instead of false PASS', async () => {
    const target = buildSingleCheckTarget('http://127.0.0.1:4173/non-existent-dapp-route', {
      lang: 'en',
      web3Enabled: false,
    });

    const run = await inspectTarget(target, {
      browser,
      stabilizeWaitMs: 50,
      fetchFn: async () => new Response('Not Found', { status: 404 }),
      beforeContextAuthRoute: async (context) => {
        await context.route('**/*', async (route) => {
          await route.fulfill({
            status: 404,
            contentType: 'text/html',
            body: '<html><body><h1>404 — This page does not exist</h1></body></html>',
          });
        });
      },
    });

    expect(run.report.verdict).toBe('BLOCK');
    expect(run.report.counts.P0).toBe(2);
    expect(run.report.viewports.desktop?.status).toBe('error');
    expect(run.report.viewports.desktop?.statusReason).toContain('HTTP 404');
  });

  it('prioritizes same-origin links and classifies incomplete retry budget exhaustion as BUDGET_TRUNCATED (P2) rather than dead_link (P1)', async () => {
    const res = await scanExtractedLinks({
      targetUrl: 'https://app.example.com/',
      sourceViewport: 'desktop',
      candidates: [
        { url: 'https://slow-social-1.example.org/profile', text: 'Social 1' },
        { url: 'https://app.example.com/healthy', text: 'Healthy Internal' },
        { url: 'https://app.example.com/slow-internal', text: 'Slow Internal' },
      ],
      sameOriginTimeoutMs: 400,
      crossOriginTimeoutMs: 600,
      totalBudgetMs: 550, // Enough for 1st 400ms attempt on slow-internal, NOT enough for 2nd 400ms retry
      concurrency: 2,
      fetchFn: async (input, init) => {
        const u = String(input);
        if (u.endsWith('/healthy')) {
          return new Response('ok', { status: 200 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    });

    // Neither slow-internal (cut off before 2 full 400ms attempts) nor slow-social-1 may be false P1 dead_links
    expect(res.deadLinks).toHaveLength(0);
    expect(res.unverifiedLinks.some((u) => u.redactedUrl.endsWith('/slow-internal') && u.status === 'BUDGET_TRUNCATED')).toBe(true);
  });

  it('returns Simplified Chinese Mock LLM diagnosis when prompt messages carry escaped JSON lang="zh"', async () => {
    const state = createDemoState();
    const req = new EventEmitter() as IncomingMessage;
    req.method = 'POST';
    req.url = '/v1/chat/completions';
    req.headers = { 'content-type': 'application/json' };

    let body = '';
    const res = {
      setHeader() {},
      writeHead() {
        return this;
      },
      end(chunk?: string) {
        if (chunk) body += chunk;
      },
    } as unknown as ServerResponse;

    const openAiPayload = JSON.stringify({
      model: 'mock-gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Respond in Simplified Chinese.' },
        { role: 'user', content: JSON.stringify({ lang: 'zh', verdict: 'BLOCK' }) },
      ],
    });
    queueMicrotask(() => {
      req.emit('data', Buffer.from(openAiPayload, 'utf8'));
      req.emit('end');
    });

    await handleAuxRequest(req, res, state);
    const parsed = JSON.parse(JSON.parse(body).choices[0].message.content);
    expect(parsed.executiveSummary).toContain('页面内置节点触发 429');
  });
});
