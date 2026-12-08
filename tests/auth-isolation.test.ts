import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import {
  BrowserNotInstalledError,
  createIsolatedViewportContext,
  launchSharedBrowser,
} from '../src/core/browser.js';

describe('core/browser — same-origin auth header isolation & missing browser handling', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchSharedBrowser();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('throws BrowserNotInstalledError with setup instructions when executablePath does not exist', async () => {
    await expect(
      launchSharedBrowser({
        executablePath: '/nonexistent/path/to/chromium-binary',
        allowSystemChromeFallback: false,
      }),
    ).rejects.toThrow(BrowserNotInstalledError);
  });

  it('injects auth.extraHTTPHeaders ONLY on same-origin requests and leaks 0% to cross-origin subresources', async () => {
    const mainOrigin = 'http://staging.acme.test:4173';
    const auxOrigin = 'http://aux.partner.test:4174';

    const recordedSameOriginHeaders: Array<Record<string, string>> = [];
    const recordedCrossOriginHeaders: Array<Record<string, string>> = [];

    const context = await createIsolatedViewportContext(
      browser,
      `${mainOrigin}/auth-check`,
      { name: 'desktop', width: 1440, height: 900, isMobile: false },
      {
        extraHTTPHeaders: {
          'x-preflight-bypass': 'top-secret-staging-token',
          authorization: 'Bearer internal-only-jwt',
        },
      },
    );

    // Register base mock network transport BEFORE installSameOriginAuthRouting runs?
    // Note: Playwright runs routes in reverse registration order (LIFO).
    // So we unroute and mount transport FIRST, then re-apply createIsolatedViewportContext's auth route,
    // OR test via context with base transport mounted first!
    await context.close();

    const rawCtx = await browser.newContext();
    await rawCtx.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      const hdrs = route.request().headers();
      if (reqUrl.startsWith(mainOrigin)) {
        recordedSameOriginHeaders.push(hdrs);
        if (reqUrl.endsWith('/auth-check')) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<!DOCTYPE html><html><body>
              <script src="${auxOrigin}/probe-headers.js"></script>
              <script>fetch("${auxOrigin}/api/ping"); fetch("${mainOrigin}/api/internal");</script>
            </body></html>`,
          });
        } else {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        }
      } else {
        recordedCrossOriginHeaders.push(hdrs);
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: 'window.__loaded = 1;',
        });
      }
    });

    const { installSameOriginAuthRouting } = await import('../src/core/browser.js');
    await installSameOriginAuthRouting(rawCtx, `${mainOrigin}/auth-check`, {
      'x-preflight-bypass': 'top-secret-staging-token',
      authorization: 'Bearer internal-only-jwt',
    });

    const page = await rawCtx.newPage();
    await page.goto(`${mainOrigin}/auth-check`);
    await page.waitForTimeout(150);

    expect(recordedSameOriginHeaders.length).toBeGreaterThanOrEqual(2);
    for (const hdr of recordedSameOriginHeaders) {
      expect(hdr['x-preflight-bypass']).toBe('top-secret-staging-token');
      expect(hdr['authorization']).toBe('Bearer internal-only-jwt');
    }

    expect(recordedCrossOriginHeaders.length).toBeGreaterThanOrEqual(2);
    for (const hdr of recordedCrossOriginHeaders) {
      expect(hdr['x-preflight-bypass']).toBeUndefined();
      expect(hdr['authorization']).toBeUndefined();
    }

    await rawCtx.close();
  });
});
