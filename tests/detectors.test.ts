import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright';
import { createDemoState, handleAuxRequest, handleMainRequest } from '../demo/server.js';
import { launchSharedBrowser } from '../src/core/browser.js';
import { inspectViewportLayout } from '../src/detectors/layout.js';
import { attachRuntimeCollector } from '../src/detectors/runtime.js';
import { detectWafChallenge } from '../src/detectors/waf.js';

const MAIN_ORIGIN = 'http://127.0.0.1:4173';
const AUX_ORIGIN = 'http://127.0.0.1:4174';

async function mountOfflineDemoTransport(context: BrowserContext) {
  const state = createDemoState();
  await context.route('**/*', async (route) => {
    const req = route.request();
    const urlObj = new URL(req.url());
    const origin = urlObj.origin;

    if (origin !== MAIN_ORIGIN && origin !== AUX_ORIGIN) {
      await route.abort();
      return;
    }

    const mockReq = new EventEmitter() as IncomingMessage;
    mockReq.method = req.method();
    mockReq.url = `${urlObj.pathname}${urlObj.search}`;
    mockReq.headers = req.headers();

    let statusCode = 200;
    const resHeaders: Record<string, string> = {};
    const bodyChunks: Buffer[] = [];

    const mockRes = {
      setHeader(k: string, v: string) {
        resHeaders[k.toLowerCase()] = v;
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            resHeaders[k.toLowerCase()] = v;
          }
        }
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        }
      },
    } as unknown as ServerResponse;

    const postBuf = req.postDataBuffer();
    queueMicrotask(() => {
      if (postBuf) mockReq.emit('data', postBuf);
      mockReq.emit('end');
    });

    if (origin === MAIN_ORIGIN) {
      await handleMainRequest(mockReq, mockRes, state, AUX_ORIGIN);
    } else {
      await handleAuxRequest(mockReq, mockRes, state);
    }

    await route.fulfill({
      status: statusCode,
      headers: resHeaders,
      body: Buffer.concat(bodyChunks),
    });
  });

  return state;
}

describe('detectors — WAF HTTP 200 challenge, anti-false-positive layout, Shadow DOM occlusion, and runtime errors', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchSharedBrowser();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('detects HTTP 200 Cloudflare Turnstile challenge page as blocked', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await mountOfflineDemoTransport(ctx);
    const page = await ctx.newPage();

    const resp = await page.goto(`${MAIN_ORIGIN}/turnstile-200`, { waitUntil: 'domcontentloaded' });
    const waf = await detectWafChallenge(page, resp);

    expect(waf.blocked).toBe(true);
    expect(waf.reason).toContain('cf-challenge-running');
    await ctx.close();
  });

  it('produces 0 false positives on /clean-saas (clipped carousel, scrollbox, offscreen fixed drawer, sticky header, hidden CTA)', async () => {
    for (const vp of [
      { name: 'desktop', width: 1440, height: 900, isMobile: false },
      { name: 'mobile', width: 390, height: 844, isMobile: true },
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.isMobile,
      });
      await mountOfflineDemoTransport(ctx);
      const page = await ctx.newPage();
      const runtime = attachRuntimeCollector(page, {
        targetUrl: `${MAIN_ORIGIN}/clean-saas`,
        ignoreConsolePatterns: [],
        ignoreUrlPatterns: [],
      });

      const resp = await page.goto(`${MAIN_ORIGIN}/clean-saas`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(150);

      const waf = await detectWafChallenge(page, resp);
      expect(waf.blocked).toBe(false);

      const layout = await inspectViewportLayout(page, {
        viewportName: vp.name,
        captureScreenshots: false,
      });

      expect(layout.isBlank).toBe(false);
      expect(layout.overflowTriggered).toBe(false);
      expect(layout.horizontalOverflowPx).toBe(0);
      expect(layout.occludedCtas).toHaveLength(0);
      expect(layout.brokenImages).toHaveLength(0);
      expect(layout.skippedCtas).toContain('.hidden-cta');

      const rt = runtime.snapshot();
      expect(rt.pageErrors).toHaveLength(0);
      expect(rt.consoleErrors).toHaveLength(0);
      expect(rt.coreAssetFailures).toHaveLength(0);

      await ctx.close();
    }
  });

  it('detects +48px overflow, 60% (3/5) Swap occlusion, and 1 uncaught PageError on mobile /dex-demo while desktop stays clean', async () => {
    // Desktop
    const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await mountOfflineDemoTransport(deskCtx);
    const deskPage = await deskCtx.newPage();
    const deskRt = attachRuntimeCollector(deskPage, {
      targetUrl: `${MAIN_ORIGIN}/dex-demo`,
      ignoreConsolePatterns: [],
      ignoreUrlPatterns: [],
    });
    await deskPage.goto(`${MAIN_ORIGIN}/dex-demo`, { waitUntil: 'domcontentloaded' });
    await deskPage.waitForTimeout(200);
    const deskLayout = await inspectViewportLayout(deskPage, {
      viewportName: 'desktop',
      captureScreenshots: true,
    });

    expect(deskLayout.overflowTriggered).toBe(false);
    expect(deskLayout.occludedCtas).toHaveLength(0);
    expect(deskRt.snapshot().pageErrors).toHaveLength(0);
    expect(deskRt.snapshot().consoleErrors).toHaveLength(0);
    expect(deskLayout.cleanScreenshotBuffer?.byteLength).toBeGreaterThan(1000);
    await deskCtx.close();

    // Mobile
    const mobCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
    });
    await mountOfflineDemoTransport(mobCtx);
    const mobPage = await mobCtx.newPage();
    const mobRt = attachRuntimeCollector(mobPage, {
      targetUrl: `${MAIN_ORIGIN}/dex-demo`,
      ignoreConsolePatterns: [],
      ignoreUrlPatterns: [],
    });
    await mobPage.goto(`${MAIN_ORIGIN}/dex-demo`, { waitUntil: 'domcontentloaded' });
    await mobPage.waitForTimeout(200);
    const mobLayout = await inspectViewportLayout(mobPage, {
      viewportName: 'mobile',
      captureScreenshots: true,
    });

    expect(mobLayout.overflowTriggered).toBe(true);
    expect(mobLayout.horizontalOverflowPx).toBe(48);
    expect(mobLayout.overflowCulprits[0]?.selector).toBe('.token-pair-bar');

    expect(mobLayout.occludedCtas).toHaveLength(1);
    expect(mobLayout.occludedCtas[0]?.label).toBe('Swap');
    expect(mobLayout.occludedCtas[0]?.occluderSelector).toBe('.promo-banner');
    expect(mobLayout.occludedCtas[0]?.occlusionRatio).toBe('60% (3/5)');

    expect(mobRt.snapshot().pageErrors).toHaveLength(1);
    expect(mobRt.snapshot().pageErrors[0]).toContain('Cannot read properties');
    expect(mobLayout.annotatedScreenshotBuffer?.byteLength).toBeGreaterThan(1000);
    await mobCtx.close();
  });

  it('pierces Shadow DOM for CTA occlusion, detects broken images, fallback root overflow, and blank hydration screen', async () => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
    });
    await mountOfflineDemoTransport(ctx);
    const page = await ctx.newPage();

    await page.goto(`${MAIN_ORIGIN}/shadow-occlusion`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(150);
    const layout = await inspectViewportLayout(page, {
      viewportName: 'mobile',
      captureScreenshots: false,
    });

    expect(layout.overflowTriggered).toBe(true);
    expect(layout.occludedCtas).toHaveLength(1);
    expect(layout.occludedCtas[0]?.label).toBe('Mint NFT');
    expect(layout.brokenImages).toHaveLength(1);

    await page.goto(`${MAIN_ORIGIN}/blank-page`, { waitUntil: 'domcontentloaded' });
    const blankLayout = await inspectViewportLayout(page, {
      viewportName: 'mobile',
      captureScreenshots: false,
    });
    expect(blankLayout.isBlank).toBe(true);

    await ctx.close();
  });
});
