import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from 'playwright';
import type { AuthConfig, ViewportConfig } from '../types.js';

export const READONLY_USER_AGENT = 'PreFlightInspector/1.0 (+readonly)';

export class BrowserNotInstalledError extends Error {
  constructor(causeMessage?: string) {
    super(
      `Chromium browser kernel is not installed or unavailable.${
        causeMessage ? ` (${causeMessage})` : ''
      }\nRun "pnpm preflight setup" (or "npx preflight setup") first.`,
    );
    this.name = 'BrowserNotInstalledError';
  }
}

export interface BrowserLaunchOptions {
  executablePath?: string;
  allowSystemChromeFallback?: boolean;
}

const DEFAULT_CHROMIUM_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];

/**
 * Launches a shared headless Chromium instance across targets.
 * Prefers explicit executablePath, then Playwright managed Chromium, then local Google Chrome channel.
 */
export async function launchSharedBrowser(
  options: BrowserLaunchOptions = {},
): Promise<Browser> {
  const explicitPath =
    options.executablePath ?? process.env.PREFLIGHT_CHROMIUM_EXECUTABLE_PATH;

  if (explicitPath) {
    try {
      return await chromium.launch({
        headless: true,
        executablePath: explicitPath,
        args: DEFAULT_CHROMIUM_ARGS,
      });
    } catch (err) {
      throw new BrowserNotInstalledError((err as Error).message);
    }
  }

  let primaryError: Error | undefined;
  try {
    return await chromium.launch({
      headless: true,
      args: DEFAULT_CHROMIUM_ARGS,
    });
  } catch (err) {
    primaryError = err as Error;
  }

  const allowSystemFallback =
    options.allowSystemChromeFallback ??
    process.env.PREFLIGHT_NO_SYSTEM_CHROME !== '1';

  if (allowSystemFallback) {
    try {
      return await chromium.launch({
        headless: true,
        channel: 'chrome',
        args: DEFAULT_CHROMIUM_ARGS,
      });
    } catch {
      // fall through to BrowserNotInstalledError
    }
  }

  throw new BrowserNotInstalledError(primaryError?.message);
}

/**
 * Enforces P0 security invariant: NEVER attach auth.extraHTTPHeaders globally to BrowserContext.
 * Injects custom headers strictly when `requestOrigin === targetOrigin` via `context.route`,
 * leaving cross-origin CDN, analytics, and RPC requests completely untouched.
 */
export async function installSameOriginAuthRouting(
  context: BrowserContext,
  targetUrl: string,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  if (!extraHeaders || Object.keys(extraHeaders).length === 0) {
    return;
  }

  const targetOrigin = new URL(targetUrl).origin;
  const normalizedExtra: Record<string, string> = {};
  for (const [k, v] of Object.entries(extraHeaders)) {
    normalizedExtra[k.toLowerCase()] = v;
  }

  await context.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    let isSameOrigin = false;
    try {
      isSameOrigin = new URL(reqUrl).origin === targetOrigin;
    } catch {
      isSameOrigin = false;
    }

    if (isSameOrigin) {
      const mergedHeaders = {
        ...route.request().headers(),
        ...normalizedExtra,
      };
      await route.fallback({ headers: mergedHeaders });
    } else {
      await route.fallback();
    }
  });
}

export async function createIsolatedViewportContext(
  browser: Browser,
  targetUrl: string,
  viewport: ViewportConfig,
  auth?: AuthConfig,
): Promise<BrowserContext> {
  const ctxOptions: BrowserContextOptions = {
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.isMobile,
    hasTouch: viewport.isMobile,
    deviceScaleFactor: 1,
    userAgent: viewport.isMobile
      ? `Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ${READONLY_USER_AGENT}`
      : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ${READONLY_USER_AGENT}`,
  };

  if (auth?.httpCredentials) {
    const targetParsed = new URL(targetUrl);
    ctxOptions.httpCredentials = {
      username: auth.httpCredentials.username,
      password: auth.httpCredentials.password,
      origin: targetParsed.origin,
    };
  }

  if (auth?.storageStatePath) {
    ctxOptions.storageState = auth.storageStatePath;
  }

  const context = await browser.newContext(ctxOptions);
  await installSameOriginAuthRouting(context, targetUrl, auth?.extraHTTPHeaders);
  return context;
}
