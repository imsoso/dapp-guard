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
      text: (a.textContent ?? a.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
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

async function probeSingleHttpUrl(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  stageSignal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<{ ok: true; status: number } | { ok: false; timedOut: boolean }> {
  const signal = AbortSignal.any([stageSignal, AbortSignal.timeout(Math.max(100, timeoutMs))]);
  try {
    let res = await fetchFn(url, {
      method: 'HEAD',
      headers,
      redirect: 'follow',
      signal,
    });

    if (res.status === 405 || res.status === 501) {
      res = await fetchFn(url, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal,
      });
    }

    return { ok: true, status: res.status };
  } catch (err) {
    const name = (err as Error)?.name ?? '';
    const msg = (err as Error)?.message ?? '';
    const timedOut =
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      stageSignal.aborted ||
      /timeout|aborted/i.test(msg);
    return { ok: false, timedOut };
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
}

/**
 * Scans extracted links with `p-limit(4)` within a 4.5s total budget:
 * - Same-origin links carry `auth` headers/Basic Auth, 2000ms timeout, 1 automatic timeout retry -> 404/410/5xx or timeout = P1 `dead_link`
 * - Cross-origin links are strictly bare (0% auth headers), 4000ms timeout, no retry -> 404/410/5xx = P1 `dead_link`, 403/429/999/timeout/truncated = P2 `unverified_link`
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
  const totalBudgetMs = options.totalBudgetMs ?? 4500;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const limit = pLimit(options.concurrency ?? 4);

  const sameOriginHeaders = buildSameOriginAuthHeaders(options.auth);
  const bareCrossOriginHeaders: Record<string, string> = {
    'user-agent': READONLY_USER_AGENT,
  };

  const deadline = Date.now() + totalBudgetMs;
  const budgetController = new AbortController();
  const budgetTimer = setTimeout(() => budgetController.abort(), totalBudgetMs);

  const deadLinks: LinksReport['deadLinks'] = [];
  const unverifiedLinks: LinksReport['unverifiedLinks'] = [];
  let checkedCount = 0;
  let truncatedCount = 0;

  // Probe same-origin links before cross-origin social/external links so slow 4s external timeouts
  // cannot starve same-origin routes inside the shared 4.5s link stage budget.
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

          if (remaining <= 80 || budgetController.signal.aborted) {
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
            // Same-origin TIMEOUT is only a confirmed P1 dead_link after 2 full `sameTimeout` attempts (Section 4.4)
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
            let completedFullRetry = false;
            let attempt = await probeSingleHttpUrl(
              cand.url,
              sameOriginHeaders,
              sameTimeout,
              budgetController.signal,
              fetchFn,
            );

            // Retry once on same-origin timeout if full retry budget permits
            const remainingAfterFirst = deadline - Date.now();
            if (
              !attempt.ok &&
              attempt.timedOut &&
              !budgetController.signal.aborted &&
              remainingAfterFirst >= sameTimeout
            ) {
              completedFullRetry = true;
              attempt = await probeSingleHttpUrl(
                cand.url,
                sameOriginHeaders,
                sameTimeout,
                budgetController.signal,
                fetchFn,
              );
            }

            if (!attempt.ok) {
              if (!completedFullRetry || budgetController.signal.aborted || Date.now() >= deadline) {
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
              return;
            }

            if (attempt.status === 404 || attempt.status === 410 || attempt.status >= 500) {
              deadLinks.push({
                redactedUrl: redacted,
                status: attempt.status,
                text: cand.text,
              });
            }
          } else {
            checkedCount++;
            // Cross-origin: strictly bare headers (never attach auth!)
            const attempt = await probeSingleHttpUrl(
              cand.url,
              bareCrossOriginHeaders,
              Math.min(crossTimeout, remaining),
              budgetController.signal,
              fetchFn,
            );

            if (!attempt.ok) {
              unverifiedLinks.push({
                redactedUrl: redacted,
                status:
                  budgetController.signal.aborted && Date.now() >= deadline
                    ? 'BUDGET_TRUNCATED'
                    : 'TIMEOUT',
                text: cand.text,
              });
              if (budgetController.signal.aborted && Date.now() >= deadline) {
                truncatedCount++;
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
