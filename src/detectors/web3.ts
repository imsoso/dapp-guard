import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page, Request } from 'playwright';
import { normalizeChainIdHex } from '../config/loader.js';
import { READONLY_USER_AGENT } from '../core/browser.js';
import type {
  ActiveRpcProbeItem,
  InterceptedRpcGroup,
  RpcEndpointConfig,
  WalletViewportProbe,
  Web3Config,
} from '../types.js';
import { evaluateInPage } from '../utils/page-eval.js';
import { redactText, redactUrl } from '../utils/redact.js';

/**
 * Mandatory security allowlist: active RPC probing may ONLY send read-only chain metadata calls.
 */
export const ALLOWED_RPC_METHODS = ['eth_chainId', 'eth_blockNumber'] as const;
export type AllowedRpcMethod = (typeof ALLOWED_RPC_METHODS)[number];

export const CORE_PASSIVE_READONLY_METHODS = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_call',
  'eth_getBalance',
]);

export function assertAllowedRpcMethod(method: string): asserts method is AllowedRpcMethod {
  if (!(ALLOWED_RPC_METHODS as readonly string[]).includes(method)) {
    throw new Error(
      `Security violation: RPC method "${method}" is not in ALLOWED_RPC_METHODS (${ALLOWED_RPC_METHODS.join(', ')})`,
    );
  }
}

export interface RawJsonRpcCallItem {
  id?: unknown;
  method: string;
}

/**
 * Strictly parses JSON-RPC 2.0 single or batch request bodies (`jsonrpc === "2.0"` and non-empty `method`).
 * Arbitrary REST/analytics POST payloads with a `"method"` property are excluded.
 */
export function parseJsonRpcRequestCalls(postData: string | null): RawJsonRpcCallItem[] {
  if (!postData || !postData.includes('"jsonrpc"')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(postData);
  } catch {
    return [];
  }

  const list = Array.isArray(parsed) ? parsed : [parsed];
  const calls: RawJsonRpcCallItem[] = [];
  for (const entry of list) {
    if (
      entry &&
      typeof entry === 'object' &&
      (entry as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
      'method' in entry &&
      typeof (entry as { method?: unknown }).method === 'string' &&
      (entry as { method: string }).method.trim().length > 0
    ) {
      calls.push({
        id: (entry as { id?: unknown }).id,
        method: (entry as { method: string }).method.trim(),
      });
    }
  }
  return calls;
}

export function isJsonRpcPostPayload(postData: string | null): boolean {
  return parseJsonRpcRequestCalls(postData).length > 0;
}

function matchesAnyUrlPattern(url: string, patterns: string[]): boolean {
  for (const pat of patterns) {
    if (pat && url.includes(pat)) return true;
  }
  return false;
}

export interface PassiveRpcRecord {
  viewport: string;
  method: string;
  redactedEndpoint: string;
  ok: boolean;
  latencyMs: number;
  errorSummary?: string;
}

export interface PassiveAttachOptions {
  viewportName?: string;
  ignoreUrlPatterns?: string[];
}

export interface PassiveViewportHandle {
  pauseCollection: () => void;
}

export class PassiveWeb3Aggregator {
  private readonly records: PassiveRpcRecord[] = [];
  private readonly pendingResponses = new Set<Promise<void>>();
  private wsErrors = 0;

  attachToPage(page: Page, options: PassiveAttachOptions = {}): PassiveViewportHandle {
    const viewportName = options.viewportName ?? 'default';
    const ignoreUrlPatterns = options.ignoreUrlPatterns ?? [];
    const reqTimings = new WeakMap<Request, number>();
    const handledRequests = new WeakSet<Request>();
    let paused = false;

    page.on('websocket', (ws) => {
      if (paused) return;
      if (matchesAnyUrlPattern(ws.url(), ignoreUrlPatterns)) return;
      ws.on('socketerror', () => {
        if (!paused) {
          this.wsErrors++;
        }
      });
    });

    page.on('request', (req) => {
      if (paused) return;
      if (req.method() === 'POST') {
        reqTimings.set(req, Date.now());
      }
    });

    page.on('requestfailed', (req) => {
      if (paused || handledRequests.has(req) || req.method() !== 'POST') return;
      if (matchesAnyUrlPattern(req.url(), ignoreUrlPatterns)) return;
      const calls = parseJsonRpcRequestCalls(req.postData());
      if (calls.length === 0) return;
      handledRequests.add(req);

      const started = reqTimings.get(req) ?? Date.now();
      const latencyMs = Math.max(1, Date.now() - started);
      const redactedEndpoint = redactUrl(req.url());
      const errText = redactText(req.failure()?.errorText ?? 'ERR_FAILED');

      for (const c of calls) {
        this.records.push({
          viewport: viewportName,
          method: c.method,
          redactedEndpoint,
          ok: false,
          latencyMs,
          errorSummary: errText,
        });
      }
    });

    page.on('response', (res) => {
      const req = res.request();
      if (paused || handledRequests.has(req) || req.method() !== 'POST') return;
      if (matchesAnyUrlPattern(req.url(), ignoreUrlPatterns)) return;
      const calls = parseJsonRpcRequestCalls(req.postData());
      if (calls.length === 0) return;
      handledRequests.add(req);

      const started = reqTimings.get(req) ?? Date.now();
      const latencyMs = Math.max(1, Date.now() - started);
      const redactedEndpoint = redactUrl(req.url());
      const httpStatus = res.status();

      const task = (async () => {
        let bodyText = '';
        try {
          bodyText = await res.text();
        } catch {
          bodyText = '';
        }

        if (httpStatus >= 400) {
          let errDetail = `HTTP ${httpStatus}`;
          try {
            const parsedErr = JSON.parse(bodyText);
            const firstErr = Array.isArray(parsedErr) ? parsedErr[0]?.error : parsedErr?.error;
            if (firstErr?.code !== undefined) {
              errDetail = `HTTP ${httpStatus} (RPC ${firstErr.code})`;
            }
          } catch {
            // keep HTTP status
          }
          for (const c of calls) {
            this.records.push({
              viewport: viewportName,
              method: c.method,
              redactedEndpoint,
              ok: false,
              latencyMs,
              errorSummary: redactText(errDetail),
            });
          }
          return;
        }

        let parsedRes: unknown;
        try {
          parsedRes = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          for (const c of calls) {
            this.records.push({
              viewport: viewportName,
              method: c.method,
              redactedEndpoint,
              ok: false,
              latencyMs,
              errorSummary: 'Invalid JSON-RPC response',
            });
          }
          return;
        }

        if (Array.isArray(parsedRes)) {
          const byId = new Map<unknown, Record<string, unknown>>();
          for (const item of parsedRes) {
            if (item && typeof item === 'object' && 'id' in item) {
              byId.set((item as { id: unknown }).id, item as Record<string, unknown>);
            }
          }

          calls.forEach((call, idx) => {
            const matched =
              (call.id !== undefined ? byId.get(call.id) : undefined) ??
              (parsedRes[idx] as Record<string, unknown> | undefined);

            const hasError = !matched || Boolean(matched.error) || !('result' in matched);
            const errObj = matched?.error as { code?: number; message?: string } | undefined;
            this.records.push({
              viewport: viewportName,
              method: call.method,
              redactedEndpoint,
              ok: !hasError,
              latencyMs,
              errorSummary: hasError
                ? redactText(
                    errObj?.code !== undefined
                      ? `RPC ${errObj.code}: ${errObj.message ?? 'error'}`
                      : 'Batch item error',
                  )
                : undefined,
            });
          });
        } else {
          const obj = parsedRes as Record<string, unknown> | null;
          const hasError = !obj || Boolean(obj.error) || !('result' in obj);
          const errObj = obj?.error as { code?: number; message?: string } | undefined;
          for (const call of calls) {
            this.records.push({
              viewport: viewportName,
              method: call.method,
              redactedEndpoint,
              ok: !hasError,
              latencyMs,
              errorSummary: hasError
                ? redactText(
                    errObj?.code !== undefined
                      ? `RPC ${errObj.code}: ${errObj.message ?? 'error'}`
                      : 'JSON-RPC error',
                  )
                : undefined,
            });
          }
        }
      })();

      this.pendingResponses.add(task);
      void task.finally(() => {
        this.pendingResponses.delete(task);
      });
    });

    return {
      pauseCollection: () => {
        paused = true;
      },
    };
  }

  async flush(timeoutMs = 300): Promise<void> {
    if (this.pendingResponses.size === 0 || timeoutMs <= 0) return;
    await Promise.race([
      Promise.allSettled([...this.pendingResponses]),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  /**
   * Aggregates passive RPC calls by `method` while enforcing PER-VIEWPORT fallback isolation:
   * `recoveredByFallback` is true ONLY if every viewport that experienced failures on `method`
   * also observed at least one successful response for `method` within its own lifecycle.
   */
  summarize(): { groups: InterceptedRpcGroup[]; wsErrorCount: number } {
    const byMethod = new Map<
      string,
      {
        endpoints: Set<string>;
        totalCalls: number;
        failedCalls: number;
        maxLatencyMs: number;
        lastErrorSummary?: string;
        byViewport: Map<string, { failed: number; succeeded: number }>;
      }
    >();

    for (const rec of this.records) {
      let bucket = byMethod.get(rec.method);
      if (!bucket) {
        bucket = {
          endpoints: new Set(),
          totalCalls: 0,
          failedCalls: 0,
          maxLatencyMs: 0,
          byViewport: new Map(),
        };
        byMethod.set(rec.method, bucket);
      }
      bucket.endpoints.add(rec.redactedEndpoint);
      bucket.totalCalls++;

      let vpStats = bucket.byViewport.get(rec.viewport);
      if (!vpStats) {
        vpStats = { failed: 0, succeeded: 0 };
        bucket.byViewport.set(rec.viewport, vpStats);
      }

      if (rec.ok) {
        vpStats.succeeded++;
      } else {
        bucket.failedCalls++;
        vpStats.failed++;
        if (rec.errorSummary) bucket.lastErrorSummary = rec.errorSummary;
      }
      if (rec.latencyMs > bucket.maxLatencyMs) {
        bucket.maxLatencyMs = rec.latencyMs;
      }
    }

    const groups: InterceptedRpcGroup[] = [];
    for (const [method, b] of byMethod.entries()) {
      const viewportsWithFailures = [...b.byViewport.values()].filter((vp) => vp.failed > 0);
      const anyViewportUnrecovered = viewportsWithFailures.some((vp) => vp.succeeded === 0);
      const recoveredByFallback =
        viewportsWithFailures.length > 0 && !anyViewportUnrecovered;

      groups.push({
        method,
        endpointsRedacted: [...b.endpoints],
        totalCalls: b.totalCalls,
        failedCalls: b.failedCalls,
        recoveredByFallback,
        maxLatencyMs: b.maxLatencyMs,
        lastErrorSummary: b.lastErrorSummary,
      });
    }

    return {
      groups,
      wsErrorCount: this.wsErrors,
    };
  }
}

function isRateLimitSignal(httpStatus?: number, rpcCode?: number, errMessage?: string): boolean {
  if (httpStatus === 429) return true;
  if (rpcCode === -32005) return true;
  if (
    errMessage &&
    /(rate[\s-]*limit|too many requests|compute units per second)/i.test(errMessage)
  ) {
    return true;
  }
  return false;
}

async function callAllowlistedRpcMethod(
  endpointUrl: string,
  method: AllowedRpcMethod,
  fetchFn: typeof fetch,
  outerSignal: AbortSignal,
  perAttemptTimeoutMs = 2500,
): Promise<{
  ok: boolean;
  timedOut: boolean;
  httpStatus?: number;
  rpcErrorCode?: number;
  result?: string;
  errorMessage?: string;
}> {
  assertAllowedRpcMethod(method);
  const attemptSignal = AbortSignal.any([
    outerSignal,
    AbortSignal.timeout(Math.max(50, perAttemptTimeoutMs)),
  ]);

  try {
    const res = await fetchFn(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': READONLY_USER_AGENT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: [],
      }),
      signal: attemptSignal,
    });

    const httpStatus = res.status;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await res.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    const rpcErr = parsed?.error as { code?: number; message?: string } | undefined;
    if (httpStatus >= 400 || rpcErr || !parsed || typeof parsed.result !== 'string') {
      return {
        ok: false,
        timedOut: false,
        httpStatus,
        rpcErrorCode: rpcErr?.code,
        errorMessage:
          rpcErr?.message ??
          (httpStatus >= 400 ? `HTTP ${httpStatus}` : 'Invalid JSON-RPC response'),
      };
    }

    return {
      ok: true,
      timedOut: false,
      httpStatus,
      result: parsed.result,
    };
  } catch (err) {
    const name = (err as Error)?.name ?? '';
    const msg = (err as Error)?.message ?? String(err);
    const timedOut =
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      outerSignal.aborted ||
      /timeout|aborted/i.test(msg);
    return {
      ok: false,
      timedOut,
      errorMessage: redactText(msg),
    };
  }
}

async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return;
  await new Promise<void>((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolveSleep();
      },
      { once: true },
    );
  });
}

/**
 * Probes all configured RPC endpoints in parallel (`Promise.all`) using ONLY allowlisted
 * `eth_chainId` and `eth_blockNumber`, bounded by a 2.5s per-attempt timeout and 7.5s total cap.
 */
export async function probeActiveRpcEndpoints(
  endpoints: RpcEndpointConfig[],
  options: {
    fetchFn?: typeof fetch;
    perAttemptTimeoutMs?: number;
    totalEndpointTimeoutMs?: number;
    retryBackoffsMs?: number[];
    outerSignal?: AbortSignal;
  } = {},
): Promise<ActiveRpcProbeItem[]> {
  if (endpoints.length === 0) return [];
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const perAttemptMs = options.perAttemptTimeoutMs ?? 2500;
  const totalCapMs = Math.max(100, options.totalEndpointTimeoutMs ?? 7500);
  const backoffs = options.retryBackoffsMs ?? [300, 700];

  return Promise.all(
    endpoints.map(async (ep): Promise<ActiveRpcProbeItem> => {
      const redactedEndpoint = redactUrl(ep.url);
      const expectedChainId = normalizeChainIdHex(ep.expectedChainId);
      const outerController = new AbortController();
      const outerTimer = setTimeout(() => outerController.abort(), totalCapMs);
      const combinedOuterSignal = options.outerSignal
        ? AbortSignal.any([outerController.signal, options.outerSignal])
        : outerController.signal;

      const startedAt = Date.now();
      let attempts = 0;

      try {
        let lastChainCall: Awaited<ReturnType<typeof callAllowlistedRpcMethod>> | undefined;

        for (let attemptIdx = 0; attemptIdx <= backoffs.length; attemptIdx++) {
          if (combinedOuterSignal.aborted) break;
          attempts++;

          const [chainRes, blockRes] = await Promise.all([
            callAllowlistedRpcMethod(
              ep.url,
              'eth_chainId',
              fetchFn,
              combinedOuterSignal,
              perAttemptMs,
            ),
            callAllowlistedRpcMethod(
              ep.url,
              'eth_blockNumber',
              fetchFn,
              combinedOuterSignal,
              perAttemptMs,
            ),
          ]);

          lastChainCall = chainRes.ok ? blockRes : chainRes;

          if (chainRes.ok && blockRes.ok) {
            const normalizedActual = normalizeChainIdHex(chainRes.result);
            const chainIdMatched = expectedChainId
              ? normalizedActual === expectedChainId
              : true;

            return {
              name: ep.name,
              redactedUrl: redactedEndpoint,
              attempts,
              ok: chainIdMatched,
              timedOut: false,
              httpStatus: chainRes.httpStatus,
              chainId: normalizedActual,
              expectedChainId,
              chainIdMatched,
              blockNumber: blockRes.result,
              latencyMs: Math.max(1, Date.now() - startedAt),
              rateLimited: false,
              error: chainIdMatched
                ? undefined
                : `Expected chainId ${expectedChainId}, received ${normalizedActual}`,
            };
          }

          const failedRes = !chainRes.ok ? chainRes : blockRes;
          if (failedRes.httpStatus === 401 || failedRes.httpStatus === 403) {
            lastChainCall = failedRes;
            break;
          }

          lastChainCall = failedRes;
          if (attemptIdx < backoffs.length && !combinedOuterSignal.aborted) {
            await sleepWithSignal(backoffs[attemptIdx]!, combinedOuterSignal);
          }
        }

        const latencyMs = Math.max(1, Date.now() - startedAt);
        const rateLimited = isRateLimitSignal(
          lastChainCall?.httpStatus,
          lastChainCall?.rpcErrorCode,
          lastChainCall?.errorMessage,
        );
        const timedOut =
          !rateLimited &&
          Boolean(combinedOuterSignal.aborted || lastChainCall?.timedOut);

        return {
          name: ep.name,
          redactedUrl: redactedEndpoint,
          attempts: Math.max(1, attempts),
          ok: false,
          timedOut,
          httpStatus: lastChainCall?.httpStatus,
          rpcErrorCode: lastChainCall?.rpcErrorCode,
          expectedChainId,
          latencyMs,
          rateLimited,
          error: redactText(
            lastChainCall?.errorMessage ??
              (timedOut ? 'Active RPC probe timed out' : 'RPC error'),
          ),
        };
      } finally {
        clearTimeout(outerTimer);
      }
    }),
  );
}

const HEURISTIC_WALLET_TEXT_RE =
  /\b(connect\s*wallet|connect|select\s*wallet)\b|连接钱包|链接钱包/i;
const DISCONNECT_TEXT_RE = /\bdisconnect\b|断开/i;

async function findVisibleWalletTrigger(
  page: Page,
  explicitSelector?: string,
): Promise<{ locator: Locator; selectorDesc: string } | null> {
  if (explicitSelector) {
    const count = await page.locator(explicitSelector).count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = page.locator(explicitSelector).nth(i);
      if (await candidate.isVisible().catch(() => false)) {
        return { locator: candidate, selectorDesc: explicitSelector };
      }
    }
    return null;
  }

  const matchedTrigger = await evaluateInPage(
    page,
    ({ matchSource, excludeSource }) => {
      const matchRe = new RegExp(matchSource, 'i');
      const excludeRe = new RegExp(excludeSource, 'i');

      function getParentAcrossShadow(node: Element): Element | null {
        if (node.parentElement) return node.parentElement;
        const root = node.getRootNode();
        return root instanceof ShadowRoot ? root.host : null;
      }

      function collectWalletCandidates(root: Document | ShadowRoot): Element[] {
        const list: Element[] = [];
        const sel =
          'w3m-button, w3m-connect-button, appkit-button, appkit-connect-button, button, [role="button"], a[class*="btn"], a[class*="connect"]';
        for (const n of root.querySelectorAll(sel)) {
          list.push(n);
        }
        for (const host of root.querySelectorAll('*')) {
          if (host.shadowRoot) {
            list.push(...collectWalletCandidates(host.shadowRoot));
          }
        }
        return list;
      }

      const candidates = collectWalletCandidates(document);
      for (const el of candidates) {
        const st = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (
          (el as HTMLButtonElement).disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          st.pointerEvents === 'none' ||
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          rect.width < 12 ||
          rect.height < 12
        ) {
          continue;
        }
        let hiddenByAncestor = false;
        let cur: Element | null = el;
        while (cur && cur !== document.documentElement) {
          if (
            cur.hasAttribute('hidden') ||
            cur.hasAttribute('inert') ||
            cur.getAttribute('aria-hidden') === 'true'
          ) {
            hiddenByAncestor = true;
            break;
          }
          const cst = window.getComputedStyle(cur);
          if (
            cst.display === 'none' ||
            cst.visibility === 'hidden' ||
            parseFloat(cst.opacity || '1') <= 0.05
          ) {
            hiddenByAncestor = true;
            break;
          }
          cur = getParentAcrossShadow(cur);
        }
        if (hiddenByAncestor) continue;

        const tag = el.tagName.toLowerCase();
        const isWebComponentWalletBtn =
          tag === 'w3m-button' ||
          tag === 'w3m-connect-button' ||
          tag === 'appkit-button' ||
          tag === 'appkit-connect-button';

        const label = [
          el.textContent ?? '',
          el.getAttribute('aria-label') ?? '',
          el.getAttribute('data-testid') ?? '',
          el.getAttribute('label') ?? '',
        ].join(' ');

        if ((isWebComponentWalletBtn || matchRe.test(label)) && !excludeRe.test(label)) {
          const attrName = 'data-preflight-wallet-idx';
          el.setAttribute(attrName, '1');
          const testId = el.getAttribute('data-testid');
          const cleanText = (el.textContent ?? el.getAttribute('label') ?? tag)
            .replace(/\s+/g, ' ')
            .trim();
          return {
            query: `[${attrName}="1"]`,
            desc: testId ? `[data-testid='${testId}']` : cleanText || 'Connect Wallet',
          };
        }
      }
      return null;
    },
    {
      matchSource: HEURISTIC_WALLET_TEXT_RE.source,
      excludeSource: DISCONNECT_TEXT_RE.source,
    },
  ).catch(() => null);

  if (!matchedTrigger) return null;
  const loc = page.locator(matchedTrigger.query).first();
  if (await loc.isVisible().catch(() => false)) {
    return { locator: loc, selectorDesc: matchedTrigger.desc };
  }
  return null;
}

/**
 * Tags any `[role="dialog"]` / modal elements that are ALREADY visible prior to clicking
 * (such as pre-existing cookie banners or announcement popups) so they cannot trigger a false pass.
 */
async function markPreExistingVisibleModals(page: Page, modalSelectors: string[]): Promise<void> {
  await evaluateInPage(
    page,
    (selectors) => {
      function isNodeEffectivelyVisible(node: Element): boolean {
        let cur: Element | null = node;
        while (cur && cur !== document.documentElement) {
          if (
            cur.hasAttribute('hidden') ||
            cur.hasAttribute('inert') ||
            cur.getAttribute('aria-hidden') === 'true'
          ) {
            return false;
          }
          const st = window.getComputedStyle(cur);
          if (
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            parseFloat(st.opacity || '1') <= 0.05
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 40) return true;
        if (node.shadowRoot && node.shadowRoot.childElementCount > 0) return true;
        return false;
      }

      for (const old of document.querySelectorAll('[data-preflight-preexisting-modal]')) {
        old.removeAttribute('data-preflight-preexisting-modal');
      }

      for (const sel of selectors) {
        let nodes: NodeListOf<Element>;
        try {
          nodes = document.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const node of nodes) {
          if (isNodeEffectivelyVisible(node)) {
            node.setAttribute('data-preflight-preexisting-modal', '1');
          }
        }
      }
    },
    modalSelectors,
  ).catch(() => {});
}

async function detectNewlyVisibleWalletModal(
  page: Page,
  modalSelectors: string[],
): Promise<string | null> {
  return evaluateInPage(
    page,
    (selectors) => {
      function isNodeEffectivelyVisible(node: Element): boolean {
        let cur: Element | null = node;
        while (cur && cur !== document.documentElement) {
          if (
            cur.hasAttribute('hidden') ||
            cur.hasAttribute('inert') ||
            cur.getAttribute('aria-hidden') === 'true'
          ) {
            return false;
          }
          const st = window.getComputedStyle(cur);
          if (
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            parseFloat(st.opacity || '1') <= 0.05
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = node.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 40) return true;
        if (node.shadowRoot && node.shadowRoot.childElementCount > 0) return true;
        return false;
      }

      for (const sel of selectors) {
        let nodes: NodeListOf<Element>;
        try {
          nodes = document.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const node of nodes) {
          if (node.getAttribute('data-preflight-preexisting-modal') === '1') {
            continue;
          }
          if (isNodeEffectivelyVisible(node)) {
            return sel;
          }
        }
      }
      return null;
    },
    modalSelectors,
  ).catch(() => null);
}

export interface OkViewportHandle {
  viewportName: string;
  page: Page;
}

export interface WalletCrossViewportOutcome {
  walletProbes: Record<string, WalletViewportProbe>;
  explicitTriggerMissingEverywhere: boolean;
  walletModalScreenshots: Record<string, string>;
}

function withBoundedPromise<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  if (timeoutMs <= 0) return Promise.resolve(onTimeout());
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolveFallback) => {
      timer = setTimeout(() => resolveFallback(onTimeout()), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Executes cross-viewport read-only wallet trigger probing AFTER first-fold screenshots complete.
 * - Accumulates results incrementally per viewport so timeouts preserve completed viewports and mark timed-out ones explicitly.
 * - Captures pre-click visible modal baseline to prevent pre-existing `[role="dialog"]` banners from causing false passes.
 */
export async function probeWalletAcrossViewports(
  okViewports: OkViewportHandle[],
  web3Config: Web3Config,
  options: {
    ignoreConsolePatterns: string[];
    outputDir?: string;
    modalWaitMs?: number;
    budgetMs?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  },
): Promise<WalletCrossViewportOutcome> {
  const walletProbes: Record<string, WalletViewportProbe> = {};
  const walletModalScreenshots: Record<string, string> = {};

  if (okViewports.length === 0) {
    return {
      walletProbes,
      explicitTriggerMissingEverywhere: false,
      walletModalScreenshots,
    };
  }

  const hardDeadline = options.deadlineMs ?? Date.now() + (options.budgetMs ?? 2800);
  const remainingMs = () => Math.max(0, hardDeadline - Date.now());

  if (remainingMs() <= 80 || options.signal?.aborted) {
    for (const vp of okViewports) {
      walletProbes[vp.viewportName] = {
        viewport: vp.viewportName,
        status: 'failed',
        triggerSelector: web3Config.walletTriggerSelector,
        modalDetected: false,
        newPageErrors: 0,
        newConsoleErrors: 0,
        notes: 'Wallet probe skipped/failed due to exhausted 19s collection budget (timeout)',
      };
    }
    return {
      walletProbes,
      explicitTriggerMissingEverywhere: false,
      walletModalScreenshots,
    };
  }

  // Step 1: Discover visible triggers across all `ok` viewports within bounded discovery budget
  const discoveryTimeout = Math.min(900, Math.max(120, Math.floor(remainingMs() * 0.4)));
  const discovered = await Promise.all(
    okViewports.map(async (vp) => {
      const discoveryRes = await withBoundedPromise(
        findVisibleWalletTrigger(vp.page, web3Config.walletTriggerSelector).then((found) => ({
          timedOut: false,
          found,
        })),
        discoveryTimeout,
        () => ({ timedOut: true, found: null }),
      );
      return {
        ...vp,
        ...discoveryRes,
      };
    }),
  );

  const anyFound = discovered.some((d) => d.found !== null);
  const anyTimedOutDuringDiscovery = discovered.some((d) => d.timedOut);

  if (!anyFound) {
    if (anyTimedOutDuringDiscovery) {
      for (const vp of discovered) {
        walletProbes[vp.viewportName] = {
          viewport: vp.viewportName,
          status: vp.timedOut ? 'failed' : 'skipped',
          triggerSelector: web3Config.walletTriggerSelector,
          modalDetected: false,
          newPageErrors: 0,
          newConsoleErrors: 0,
          notes: vp.timedOut
            ? 'Wallet trigger discovery timed out before budget expired'
            : 'No wallet trigger matched heuristic selectors',
        };
      }
      return {
        walletProbes,
        explicitTriggerMissingEverywhere: false,
        walletModalScreenshots,
      };
    }

    const explicitMissing = Boolean(web3Config.walletTriggerSelector);
    for (const vp of discovered) {
      walletProbes[vp.viewportName] = {
        viewport: vp.viewportName,
        status: explicitMissing ? 'failed' : 'skipped',
        triggerSelector: web3Config.walletTriggerSelector,
        modalDetected: false,
        newPageErrors: 0,
        newConsoleErrors: 0,
        notes: explicitMissing
          ? `Configured walletTriggerSelector "${web3Config.walletTriggerSelector}" not visible in any healthy viewport`
          : 'No wallet trigger matched heuristic selectors',
      };
    }
    return {
      walletProbes,
      explicitTriggerMissingEverywhere: explicitMissing,
      walletModalScreenshots,
    };
  }

  // Step 2: Pre-seed default status for every viewport so partial completion is always preserved
  const modalWaitMs = options.modalWaitMs ?? 1500;
  for (const vp of discovered) {
    if (!vp.found) {
      walletProbes[vp.viewportName] = {
        viewport: vp.viewportName,
        status: vp.timedOut ? 'failed' : 'skipped',
        triggerSelector: web3Config.walletTriggerSelector,
        modalDetected: false,
        newPageErrors: 0,
        newConsoleErrors: 0,
        notes: vp.timedOut
          ? 'Wallet trigger discovery timed out in this viewport'
          : 'Not rendered or hidden in this viewport (covered by sibling viewport)',
      };
    } else {
      walletProbes[vp.viewportName] = {
        viewport: vp.viewportName,
        status: 'failed',
        triggerSelector: vp.found.selectorDesc,
        modalDetected: false,
        newPageErrors: 0,
        newConsoleErrors: 0,
        notes: 'Wallet probe timed out before completion',
      };
    }
  }

  await Promise.all(
    discovered.map(async (vp) => {
      if (!vp.found) return;

      let newPageErrors = 0;
      let newConsoleErrors = 0;
      const onPageError = () => {
        newPageErrors++;
      };
      const onConsole = (msg: { type: () => string; text: () => string }) => {
        if (msg.type() !== 'error') return;
        const text = msg.text();
        if (text.startsWith('Failed to load resource:')) return;
        if (options.ignoreConsolePatterns.some((p) => p && text.includes(p))) return;
        newConsoleErrors++;
      };

      vp.page.on('pageerror', onPageError);
      vp.page.on('console', onConsole);

      let modalSelector: string | null = null;
      let hitProbeTimeout = false;

      try {
        await markPreExistingVisibleModals(vp.page, web3Config.expectedWalletModalSelectors);

        const clickBudget = Math.min(1100, Math.max(100, remainingMs() - 150));
        if (remainingMs() <= 100 || options.signal?.aborted) {
          hitProbeTimeout = true;
        } else {
          await vp.found.locator.click({ timeout: clickBudget });

          const pollDeadline = Math.min(hardDeadline - 40, Date.now() + modalWaitMs);
          while (Date.now() < pollDeadline && !options.signal?.aborted) {
            modalSelector = await detectNewlyVisibleWalletModal(
              vp.page,
              web3Config.expectedWalletModalSelectors,
            );
            if (modalSelector) break;
            const sleepStep = Math.min(85, pollDeadline - Date.now());
            if (sleepStep <= 10) break;
            await sleepWithSignal(sleepStep, options.signal ?? new AbortController().signal);
          }

          if (!modalSelector && (Date.now() >= hardDeadline - 60 || options.signal?.aborted)) {
            hitProbeTimeout = true;
          }
        }

        if (modalSelector && options.outputDir && remainingMs() > 140 && !options.signal?.aborted) {
          await mkdir(options.outputDir, { recursive: true });
          const fileName = `${vp.viewportName}-wallet-modal.jpg`;
          const shotBudget = Math.min(700, Math.max(120, remainingMs() - 40));
          const buf = await vp.page
            .screenshot({
              type: 'jpeg',
              quality: 66,
              fullPage: false,
              animations: 'disabled',
              timeout: shotBudget,
            })
            .catch(() => null);
          if (buf) {
            await writeFile(join(options.outputDir, fileName), buf);
            walletModalScreenshots[vp.viewportName] = fileName;
          }
        }
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err);
        const isTimeoutErr = /timeout/i.test(msg) || options.signal?.aborted || remainingMs() <= 50;
        walletProbes[vp.viewportName] = {
          viewport: vp.viewportName,
          status: 'failed',
          triggerSelector: vp.found.selectorDesc,
          modalDetected: false,
          newPageErrors,
          newConsoleErrors,
          notes: isTimeoutErr
            ? `Wallet trigger click timed out: ${redactText(msg)}`
            : `Wallet trigger click failed: ${redactText(msg)}`,
        };
        return;
      } finally {
        vp.page.off('pageerror', onPageError);
        vp.page.off('console', onConsole);
      }

      const modalDetected = modalSelector !== null;
      const passed = modalDetected && newPageErrors === 0;
      walletProbes[vp.viewportName] = {
        viewport: vp.viewportName,
        status: passed ? 'passed' : 'failed',
        triggerSelector: vp.found.selectorDesc,
        modalDetected,
        modalSelector: modalSelector ?? undefined,
        newPageErrors,
        newConsoleErrors,
        notes: modalDetected
          ? newPageErrors > 0
            ? `Modal (${modalSelector}) opened but threw ${newPageErrors} uncaught PageError(s)`
            : newConsoleErrors > 0
              ? `Modal (${modalSelector}) opened with ${newConsoleErrors} console.error(s)`
              : `Modal (${modalSelector}) opened cleanly`
          : hitProbeTimeout
            ? 'Wallet probe timed out before modal was detected'
            : `No new wallet modal detected within ${modalWaitMs}ms`,
      };
    }),
  );

  return {
    walletProbes,
    explicitTriggerMissingEverywhere: false,
    walletModalScreenshots,
  };
}
