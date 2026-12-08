import type { Page, Request } from 'playwright';
import { redactText, redactUrl } from '../utils/redact.js';

export interface NetworkFailureEntry {
  redactedUrl: string;
  resourceType: string;
  isCoreSameOriginAsset: boolean;
  statusOrReason: string;
}

export interface RuntimeCollectorSnapshot {
  pageErrors: string[];
  consoleErrors: string[];
  coreAssetFailures: NetworkFailureEntry[];
  otherResourceFailures: NetworkFailureEntry[];
}

export interface RuntimeCollectorHandle {
  snapshot: () => RuntimeCollectorSnapshot;
  getCounts: () => { pageErrors: number; consoleErrors: number };
  pauseCollection: () => void;
}

function matchesAnyPattern(value: string, patterns: string[]): boolean {
  for (const pat of patterns) {
    if (!pat) continue;
    if (value.includes(pat)) return true;
  }
  return false;
}

function isLikelyJsonRpcRequest(req: Request, knownRpcUrls: Set<string>): boolean {
  const url = req.url();
  if (knownRpcUrls.has(url)) return true;
  if (req.method() !== 'POST') return false;
  const postData = req.postData();
  if (!postData) return false;
  return postData.includes('"jsonrpc"') && postData.includes('"method"');
}

function isCoreSameOriginStaticAsset(
  reqUrl: string,
  resourceType: string,
  targetOrigin: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(reqUrl);
  } catch {
    return false;
  }
  if (parsed.origin !== targetOrigin) return false;
  if (resourceType === 'script' || resourceType === 'stylesheet') return true;
  return /\.(?:m?js|css)(?:$|\?)/i.test(parsed.pathname);
}

/**
 * Attaches listeners to capture load-time uncaught PageErrors, non-ignored Console Errors,
 * and non-RPC resource failures (splitting P1 same-origin .js/.css from P2 other resources).
 */
export function attachRuntimeCollector(
  page: Page,
  options: {
    targetUrl: string;
    ignoreConsolePatterns: string[];
    ignoreUrlPatterns: string[];
    knownRpcUrls?: string[];
  },
): RuntimeCollectorHandle {
  const targetOrigin = new URL(options.targetUrl).origin;
  const knownRpcSet = new Set(options.knownRpcUrls ?? []);
  const seenFailedReqKeys = new Set<string>();

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const coreAssetFailures: NetworkFailureEntry[] = [];
  const otherResourceFailures: NetworkFailureEntry[] = [];
  let paused = false;

  page.on('pageerror', (err) => {
    if (paused) return;
    const msg = err?.message || String(err);
    pageErrors.push(redactText(msg));
  });

  page.on('console', (msg) => {
    if (paused) return;
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // Skip browser-synthesized "Failed to load resource:" messages because network & RPC listeners classify them accurately
    if (text.startsWith('Failed to load resource:')) return;
    if (matchesAnyPattern(text, options.ignoreConsolePatterns)) return;
    consoleErrors.push(redactText(text));
  });

  page.on('requestfailed', (req) => {
    if (paused) return;
    const resourceType = req.resourceType();
    if (resourceType === 'document' || resourceType === 'image') return;
    const url = req.url();
    if (url.endsWith('/favicon.ico')) return;
    if (matchesAnyPattern(url, options.ignoreUrlPatterns)) return;
    if (isLikelyJsonRpcRequest(req, knownRpcSet)) return;

    const failureText = req.failure()?.errorText ?? 'ERR_FAILED';
    if (failureText.includes('ERR_ABORTED')) return;

    const key = `${req.method()}:${url}`;
    if (seenFailedReqKeys.has(key)) return;
    seenFailedReqKeys.add(key);

    const entry: NetworkFailureEntry = {
      redactedUrl: redactUrl(url),
      resourceType,
      isCoreSameOriginAsset: isCoreSameOriginStaticAsset(url, resourceType, targetOrigin),
      statusOrReason: redactText(failureText),
    };
    if (entry.isCoreSameOriginAsset) {
      coreAssetFailures.push(entry);
    } else {
      otherResourceFailures.push(entry);
    }
  });

  page.on('response', (res) => {
    if (paused) return;
    const status = res.status();
    if (status < 400) return;
    const req = res.request();
    const resourceType = req.resourceType();
    // Document handled by navigation/WAF; broken <img> handled by layout broken_image detector
    if (resourceType === 'document' || resourceType === 'image') return;
    const url = res.url();
    if (url.endsWith('/favicon.ico')) return;
    if (matchesAnyPattern(url, options.ignoreUrlPatterns)) return;
    if (isLikelyJsonRpcRequest(req, knownRpcSet)) return;

    const key = `${req.method()}:${url}`;
    if (seenFailedReqKeys.has(key)) return;
    seenFailedReqKeys.add(key);

    const entry: NetworkFailureEntry = {
      redactedUrl: redactUrl(url),
      resourceType,
      isCoreSameOriginAsset: isCoreSameOriginStaticAsset(url, resourceType, targetOrigin),
      statusOrReason: `HTTP ${status}`,
    };
    if (entry.isCoreSameOriginAsset) {
      coreAssetFailures.push(entry);
    } else {
      otherResourceFailures.push(entry);
    }
  });

  return {
    snapshot: () => ({
      pageErrors: [...pageErrors],
      consoleErrors: [...consoleErrors],
      coreAssetFailures: [...coreAssetFailures],
      otherResourceFailures: [...otherResourceFailures],
    }),
    getCounts: () => ({
      pageErrors: pageErrors.length,
      consoleErrors: consoleErrors.length,
    }),
    pauseCollection: () => {
      paused = true;
    },
  };
}
