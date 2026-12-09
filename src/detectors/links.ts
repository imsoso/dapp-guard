import pLimit from 'p-limit';
import type { Page } from 'playwright';
import { READONLY_USER_AGENT } from '../core/browser.js';
import type { AuthConfig, LinksReport } from '../types.js';
import { evaluateInPage } from '../utils/page-eval.js';
import { redactUrl } from '../utils/redact.js';

export interface ExtractedLinkCandidate {
  url: string;
  text: string;
}

const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function extractLinksFromPage(
  page: Page,
  maxLinksToCheck: number,
): Promise<ExtractedLinkCandidate[]> {
  if (maxLinksToCheck <= 0) return [];

  const rawLinks = await evaluateInPage(page, () => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    return anchors.map((a) => ({
      rawHref: a.getAttribute('href') ?? '',
      resolvedHref: (a as HTMLAnchorElement).href ?? '',
      text: (a.textContent ?? a.getAttribute('aria-label') ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60),
    }));
  }).catch(() => []);

  const seen = new Set<string>();
  const out: ExtractedLinkCandidate[] = [];

  for (const item of rawLinks) {
    const trimmed = item.rawHref.trim();
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      /^(mailto:|tel:|javascript:|data:|blob:)/i.test(trimmed)
    ) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(item.resolvedHref);
    } catch {
      continue;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    parsed.hash = '';
    const normalized = parsed.toString();

    if (seen.has(normalized)) continue;
    seen.add(normalized);

    out.push({
      url: normalized,
      text: item.text || parsed.pathname || normalized,
    });

    if (out.length >= maxLinksToCheck) break;
  }

  return out;
}

type ProbeOutcome =
  | {
      ok: true;
      status: number;
      finalOriginIsSame: boolean;
    }
  | {
      ok: false;
      budgetAborted: boolean;
      timedOut: boolean;
      lastHopSameOrigin: boolean;
    };

/**
 * Probes an HTTP(S) link hop-by-hop with `redirect: 'manual'` so custom `auth.extraHTTPHeaders`
 * and Basic Auth are attached ONLY while `currentOrigin === targetOrigin`, and stripped to
 * bare `User-Agent` immediately upon any cross-origin redirect hop.
 */
async function probeSingleHttpUrlManualRedirects(
  initialUrl: string,
  targetOrigin: string,
  sameOriginHeaders: Record<string, string>,
  bareCrossOriginHeaders: Record<string, string>,
  timeoutMs: number,
  stageSignal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<ProbeOutcome> {
  const attemptTimeoutSignal = AbortSignal.timeout(Math.max(100, timeoutMs));
  const combinedSignal = AbortSignal.any([stageSignal, attemptTimeoutSignal]);

  let currentUrl = initialUrl;
  let currentMethod: 'HEAD' | 'GET' = 'HEAD';
  let lastHopSameOrigin = new URL(initialUrl).origin === targetOrigin;

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const currentParsed = new URL(currentUrl);
      const isHopSameOrigin = currentParsed.origin === targetOrigin;
      lastHopSameOrigin = isHopSameOrigin;
      const hopHeaders = isHopSameOrigin ? sameOriginHeaders : bareCrossOriginHeaders;

      let res = await fetchFn(currentUrl, {
        method: currentMethod,
        headers: hopHeaders,
        redirect: 'manual',
        signal: combinedSignal,
      });

      if ((res.status === 405 || res.status === 501) && currentMethod === 'HEAD') {
        currentMethod = 'GET';
        res = await fetchFn(currentUrl, {
          method: 'GET',
          headers: hopHeaders,
          redirect: 'manual',
          signal: combinedSignal,
        });
      }

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          return {
            ok: true,
            status: res.status,
            finalOriginIsSame: isHopSameOrigin,
          };
        }
        if (hop === MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            budgetAborted: false,
            timedOut: false,
            lastHopSameOrigin: isHopSameOrigin,
          };
        }

        let nextParsed: URL;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          return {
            ok: false,
            budgetAborted: false,
            timedOut: false,
            lastHopSameOrigin: isHopSameOrigin,
          };
        }

        // Redirects to non-HTTP custom schemes (e.g. mailto:, tg:, discord:) mean the HTTP jump succeeded
        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          return {
            ok: true,
            status: 200,
            finalOriginIsSame: false,
          };
        }

        currentUrl = nextParsed.toString();
        continue;
      }

      return {
        ok: true,
        status: res.status,
        finalOriginIsSame: isHopSameOrigin,
      };
    }

    return {
      ok: false,
      budgetAborted: false,
      timedOut: false,
      lastHopSameOrigin,
    };
  } catch (err) {
    const name = (err as Error)?.name ?? '';
    const msg = (err as Error)?.message ?? '';
    const budgetAborted = stageSignal.aborted;
    const timedOut =
      !budgetAborted &&
      (attemptTimeoutSignal.aborted ||
        name === 'TimeoutError' ||
        (name === 'AbortError' && /timeout|aborted/i.test(msg)));

    return {
      ok: false,
      budgetAborted,
      timedOut,
      lastHopSameOrigin,
    };
  }
}

function buildSameOriginAuthHeaders(auth?: AuthConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': READONLY_USER_AGENT,
  };
  if (auth?.extraHTTPHeaders) {
    for (const [k, v] of Object.entries(auth.extraHTTPHeaders)) {
      headers[k.toLowerCase()] = v;
    }
  }
  if (auth?.httpCredentials) {
    const encoded = Buffer.from(
      `${auth.httpCredentials.username}:${auth.httpCredentials.password}`,
      'utf8',
    ).toString('base64');
    if (!headers['authorization']) {
      headers['authorization'] = `Basic ${encoded}`;
    }
  }
  return headers;
}

export interface ScanLinksOptions {
  targetUrl: string;
  sourceViewport: string | null;
  candidates: ExtractedLinkCandidate[];
  auth?: AuthConfig;
  sameOriginTimeoutMs?: number;
  crossOriginTimeoutMs?: number;
  totalBudgetMs?: number;
  concurrency?: number;
  fetchFn?: typeof fetch;
  outerSignal?: AbortSignal;
}

/**
 * Scans extracted links with `p-limit(4)` within a 4.5s total budget:
 * - Hop-by-hop manual redirect handling guarantees 0% auth header leakage when same-origin links redirect cross-origin.
 * - Same-origin links: 2000ms timeout, 1 automatic retry on timeout OR transient network error (e.g. ECONNRESET) -> 404/410/5xx, 2x timeout, or 2x network error = P1 `dead_link`; 401/403/429/999 = P2 `unverified_link`.
 * - Cross-origin links: strictly bare headers, 4000ms timeout, no retry -> 404/410/5xx = P1 `dead_link`; 401/403/429/999/timeout/network-error/truncated = P2 `unverified_link`.
 */
export async function scanExtractedLinks(options: ScanLinksOptions): Promise<LinksReport> {
  if (!options.sourceViewport) {
    return {
      sourceViewport: null,
      skippedReason: 'no_ok_viewport',
      checkedCount: 0,
      truncatedCount: 0,
      deadLinks: [],
      unverifiedLinks: [],
    };
  }

  const targetOrigin = new URL(options.targetUrl).origin;
  const sameTimeout = options.sameOriginTimeoutMs ?? 2000;
  const crossTimeout = options.crossOriginTimeoutMs ?? 4000;
  const totalBudgetMs = Math.max(0, options.totalBudgetMs ?? 4500);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const limit = pLimit(options.concurrency ?? 4);

  const sameOriginHeaders = buildSameOriginAuthHeaders(options.auth);
  const bareCrossOriginHeaders: Record<string, string> = {
    'user-agent': READONLY_USER_AGENT,
  };

  const deadline = Date.now() + totalBudgetMs;
  const budgetController = new AbortController();
  const budgetTimer = setTimeout(() => budgetController.abort(), totalBudgetMs);
  const stageSignal = options.outerSignal
    ? AbortSignal.any([budgetController.signal, options.outerSignal])
    : budgetController.signal;

  const deadLinks: LinksReport['deadLinks'] = [];
  const unverifiedLinks: LinksReport['unverifiedLinks'] = [];
  let checkedCount = 0;
  let truncatedCount = 0;

  // Probe same-origin links before cross-origin links so slow 4s external timeouts cannot starve same-origin routes
  const orderedCandidates = [...options.candidates].sort((a, b) => {
    const aSame = new URL(a.url).origin === targetOrigin ? 0 : 1;
    const bSame = new URL(b.url).origin === targetOrigin ? 0 : 1;
    return aSame - bSame;
  });

  try {
    await Promise.all(
      orderedCandidates.map((cand) =>
        limit(async () => {
          const remaining = deadline - Date.now();
          const redacted = redactUrl(cand.url);

          if (remaining <= 80 || stageSignal.aborted) {
            truncatedCount++;
            unverifiedLinks.push({
              redactedUrl: redacted,
              status: 'BUDGET_TRUNCATED',
              text: cand.text,
            });
            return;
          }

          const isSameOrigin = new URL(cand.url).origin === targetOrigin;

          if (isSameOrigin) {
            if (remaining < sameTimeout) {
              truncatedCount++;
              unverifiedLinks.push({
                redactedUrl: redacted,
                status: 'BUDGET_TRUNCATED',
                text: cand.text,
              });
              return;
            }

            checkedCount++;
            let completedFullTimeoutRetry = false;
            let completedRetryAttempt = false;
            let attempt = await probeSingleHttpUrlManualRedirects(
              cand.url,
              targetOrigin,
              sameOriginHeaders,
              bareCrossOriginHeaders,
              sameTimeout,
              stageSignal,
              fetchFn,
            );

            // Retry once on same-origin timeout OR transient network error (e.g. ECONNRESET) before grading P1 dead_link
            const remainingAfterFirst = deadline - Date.now();
            if (
              !attempt.ok &&
              !attempt.budgetAborted &&
              attempt.lastHopSameOrigin &&
              !stageSignal.aborted
            ) {
              const canRetryTimeout = attempt.timedOut && remainingAfterFirst >= sameTimeout;
              const canRetryNetworkErr = !attempt.timedOut && remainingAfterFirst >= 250;

              if (canRetryTimeout || canRetryNetworkErr) {
                const retryBudget = Math.min(sameTimeout, remainingAfterFirst);
                completedRetryAttempt = true;
                completedFullTimeoutRetry = retryBudget >= sameTimeout;
                attempt = await probeSingleHttpUrlManualRedirects(
                  cand.url,
                  targetOrigin,
                  sameOriginHeaders,
                  bareCrossOriginHeaders,
                  retryBudget,
                  stageSignal,
                  fetchFn,
                );
              }
            }

            if (!attempt.ok) {
              if (attempt.budgetAborted || stageSignal.aborted) {
                unverifiedLinks.push({
                  redactedUrl: redacted,
                  status: 'BUDGET_TRUNCATED',
                  text: cand.text,
                });
                truncatedCount++;
              } else if (attempt.timedOut) {
                if (!attempt.lastHopSameOrigin) {
                  // Timed out after redirecting to an external origin
                  unverifiedLinks.push({
                    redactedUrl: redacted,
                    status: 'TIMEOUT',
                    text: cand.text,
                  });
                } else if (!completedFullTimeoutRetry) {
                  // Stage budget did not have room for a full 2s second attempt
                  unverifiedLinks.push({
                    redactedUrl: redacted,
                    status: 'BUDGET_TRUNCATED',
                    text: cand.text,
                  });
                  truncatedCount++;
                } else {
                  deadLinks.push({
                    redactedUrl: redacted,
                    status: 'TIMEOUT',
                    text: cand.text,
                  });
                }
              } else {
                // Non-timeout network failure (connection refused, ECONNRESET, DNS/TLS error, redirect loop)
                if (!attempt.lastHopSameOrigin) {
                  unverifiedLinks.push({
                    redactedUrl: redacted,
                    status: 'NETWORK_ERROR',
                    text: cand.text,
                  });
                } else if (!completedRetryAttempt) {
                  // Not enough remaining stage budget to confirm with a 2nd attempt -> avoid single-flake P1 false positive
                  unverifiedLinks.push({
                    redactedUrl: redacted,
                    status: 'BUDGET_TRUNCATED',
                    text: cand.text,
                  });
                  truncatedCount++;
                } else {
                  deadLinks.push({
                    redactedUrl: redacted,
                    status: 'NETWORK_ERROR',
                    text: cand.text,
                  });
                }
              }
              return;
            }

            if (attempt.status === 404 || attempt.status === 410 || attempt.status >= 500) {
              deadLinks.push({
                redactedUrl: redacted,
                status: attempt.status,
                text: cand.text,
              });
            } else if (
              attempt.status === 401 ||
              attempt.status === 403 ||
              attempt.status === 429 ||
              attempt.status === 999
            ) {
              unverifiedLinks.push({
                redactedUrl: redacted,
                status: attempt.status,
                text: cand.text,
              });
            }
          } else {
            checkedCount++;
            const attempt = await probeSingleHttpUrlManualRedirects(
              cand.url,
              targetOrigin,
              sameOriginHeaders,
              bareCrossOriginHeaders,
              Math.min(crossTimeout, remaining),
              stageSignal,
              fetchFn,
            );

            if (!attempt.ok) {
              if (attempt.budgetAborted || stageSignal.aborted) {
                unverifiedLinks.push({
                  redactedUrl: redacted,
                  status: 'BUDGET_TRUNCATED',
                  text: cand.text,
                });
                truncatedCount++;
              } else {
                unverifiedLinks.push({
                  redactedUrl: redacted,
                  status: attempt.timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
                  text: cand.text,
                });
              }
              return;
            }

            if (attempt.status === 404 || attempt.status === 410 || attempt.status >= 500) {
              deadLinks.push({
                redactedUrl: redacted,
                status: attempt.status,
                text: cand.text,
              });
            } else if (
              attempt.status === 401 ||
              attempt.status === 403 ||
              attempt.status === 429 ||
              attempt.status === 999
            ) {
              unverifiedLinks.push({
                redactedUrl: redacted,
                status: attempt.status,
                text: cand.text,
              });
            }
          }
        }),
      ),
    );
  } finally {
    clearTimeout(budgetTimer);
  }

  return {
    sourceViewport: options.sourceViewport,
    checkedCount,
    truncatedCount,
    deadLinks,
    unverifiedLinks,
  };
}
