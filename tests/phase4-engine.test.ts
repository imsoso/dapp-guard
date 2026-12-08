import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright';
import {
  createDemoState,
  handleAuxRequest,
  handleMainRequest,
  type DemoServerState,
} from '../demo/server.js';
import { buildSingleCheckTarget } from '../src/config/loader.js';
import { launchSharedBrowser } from '../src/core/browser.js';
import { inspectTarget } from '../src/core/runner.js';
import { scoreDraftIssues } from '../src/core/scorer.js';
import {
  ALLOWED_RPC_METHODS,
  assertAllowedRpcMethod,
  probeActiveRpcEndpoints,
} from '../src/detectors/web3.js';

const MAIN_ORIGIN = 'http://127.0.0.1:4173';
const AUX_ORIGIN = 'http://127.0.0.1:4174';

function createVirtualDemoEnvironment() {
  const state: DemoServerState = createDemoState();

  async function dispatch(
    urlStr: string,
    method: string,
    headers: Record<string, string>,
    bodyBuf?: Buffer,
  ): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    const parsed = new URL(urlStr);
    if (parsed.origin !== MAIN_ORIGIN && parsed.origin !== AUX_ORIGIN) {
      throw new TypeError(`connect ECONNREFUSED ${parsed.origin}`);
    }

    const mockReq = new EventEmitter() as IncomingMessage;
    mockReq.method = method;
    mockReq.url = `${parsed.pathname}${parsed.search}`;
    mockReq.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );

    let statusCode = 200;
    const resHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];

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
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        }
      },
    } as unknown as ServerResponse;

    queueMicrotask(() => {
      if (bodyBuf) mockReq.emit('data', bodyBuf);
      mockReq.emit('end');
    });

    if (parsed.origin === MAIN_ORIGIN) {
      await handleMainRequest(mockReq, mockRes, state, AUX_ORIGIN);
    } else {
      await handleAuxRequest(mockReq, mockRes, state);
    }

    return {
      status: statusCode,
      headers: resHeaders,
      body: Buffer.concat(chunks),
    };
  }

  async function mountOnContext(context: BrowserContext): Promise<void> {
    await context.route('**/*', async (route) => {
      const req = route.request();
      try {
        const res = await dispatch(
          req.url(),
          req.method(),
          req.headers(),
          req.postDataBuffer() ?? undefined,
        );
        await route.fulfill({
          status: res.status,
          headers: res.headers,
          body: res.body,
        });
      } catch {
        await route.abort('connectionrefused');
      }
    });
  }

  const virtualFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const bodyBuf =
      typeof init?.body === 'string' ? Buffer.from(init.body, 'utf8') : undefined;

    const out = await dispatch(urlStr, method, rawHeaders, bodyBuf);
    // Node's fetch Response rejects body on 204
    const bodyForResponse =
      out.status === 204 || method === 'HEAD' ? null : new Uint8Array(out.body);
    return new Response(bodyForResponse, {
      status: out.status,
      headers: out.headers,
    });
  };

  return { state, mountOnContext, virtualFetch };
}

describe('Phase 4 — Web3 allowlist, link credential isolation, capped scorer, and 27/100 dex-demo golden snapshot', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchSharedBrowser();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('locks active RPC probing strictly to ALLOWED_RPC_METHODS (eth_chainId & eth_blockNumber)', async () => {
    expect(ALLOWED_RPC_METHODS).toEqual(['eth_chainId', 'eth_blockNumber']);
    expect(() => assertAllowedRpcMethod('eth_sendTransaction')).toThrow(/Security violation/);
    expect(() => assertAllowedRpcMethod('personal_sign')).toThrow(/Security violation/);

    const env = createVirtualDemoEnvironment();
    const results = await probeActiveRpcEndpoints(
      [
        {
          name: 'Mainnet Healthy',
          url: `${AUX_ORIGIN}/v2/healthyKey123456789`,
          expectedChainId: '0x1',
        },
        {
          name: 'Chain Mismatch',
          url: `${AUX_ORIGIN}/v2/wrongChainKey123456`,
          expectedChainId: '0x1',
        },
        {
          name: 'Unauthorized',
          url: `${AUX_ORIGIN}/v2/unauthKey1234567890`,
        },
      ],
      { fetchFn: env.virtualFetch, retryBackoffsMs: [10, 20] },
    );

    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.chainIdMatched).toBe(true);
    expect(results[0]?.redactedUrl).toBe(`${AUX_ORIGIN}/v2/<REDACTED>`);

    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.chainIdMatched).toBe(false);
    expect(results[1]?.chainId).toBe('0x89');

    expect(results[2]?.ok).toBe(false);
    expect(results[2]?.httpStatus).toBe(401);

    // Every RPC method called on aux server must strictly belong to ALLOWED_RPC_METHODS
    for (const m of env.state.activeOrPassiveRpcMethods) {
      expect(['eth_chainId', 'eth_blockNumber']).toContain(m);
    }
  });

  it('grades Batch JSON-RPC fallback recovery (/rpc-fallback) as P2 instead of P0', async () => {
    const env = createVirtualDemoEnvironment();
    const target = buildSingleCheckTarget(`${MAIN_ORIGIN}/rpc-fallback`, { lang: 'en' });

    const { report } = await inspectTarget(target, {
      browser,
      stabilizeWaitMs: 250,
      beforeContextAuthRoute: env.mountOnContext,
      fetchFn: env.virtualFetch,
    });

    expect(report.counts.P0).toBe(0);
    expect(report.verdict).toBe('PASS');
    const chainGroup = report.web3?.interceptedRpcGroups.find((g) => g.method === 'eth_chainId');
    expect(chainGroup?.recoveredByFallback).toBe(true);
    expect(report.issues.some((i) => i.category === 'web3_rpc_issue' && i.severity === 'P2')).toBe(
      true,
    );
  });

  it('never leaks auth.extraHTTPHeaders to cross-origin subresources OR cross-origin link probes', async () => {
    const env = createVirtualDemoEnvironment();
    const target = buildSingleCheckTarget(`${MAIN_ORIGIN}/auth-check`, {
      web3Enabled: false,
      extraHeaders: {
        'x-preflight-bypass': 'super-secret-staging-bypass',
      },
    });

    const { report } = await inspectTarget(target, {
      browser,
      stabilizeWaitMs: 150,
      beforeContextAuthRoute: env.mountOnContext,
      fetchFn: env.virtualFetch,
    });

    expect(report.links.checkedCount).toBe(2);
    expect(env.state.mainRequests.length).toBeGreaterThanOrEqual(2);
    for (const req of env.state.mainRequests) {
      expect(req.headers['x-preflight-bypass']).toBe('super-secret-staging-bypass');
    }

    // Both browser subresource (<script src=":4174/probe-headers">) and links.ts probe (:4174/external-ok) hit auxRequests
    expect(env.state.auxRequests.length).toBeGreaterThanOrEqual(2);
    for (const auxReq of env.state.auxRequests) {
      expect(auxReq.headers['x-preflight-bypass']).toBeUndefined();
      expect(auxReq.headers['authorization']).toBeUndefined();
    }
  });

  it('produces P0 BLOCK when target navigation fails (DNS / connection refused)', async () => {
    const env = createVirtualDemoEnvironment();
    const target = buildSingleCheckTarget('http://unreachable.invalid.test/app', {
      web3Enabled: false,
    });

    const { report } = await inspectTarget(target, {
      browser,
      stabilizeWaitMs: 50,
      beforeContextAuthRoute: env.mountOnContext,
      fetchFn: env.virtualFetch,
    });

    expect(report.verdict).toBe('BLOCK');
    expect(report.counts.P0).toBe(2); // desktop + mobile navigation_or_blank_failure
    expect(report.deductionSummary.byCategory.navigation_or_blank_failure?.capped).toBe(60);
    expect(report.links.skippedReason).toBe('no_ok_viewport');
  });

  it('enforces Verdict priority: BLOCK > INCONCLUSIVE > WARN > PASS', () => {
    const blockedVp = {
      viewport: 'desktop',
      width: 1440,
      height: 900,
      status: 'blocked' as const,
      loadTimeMs: 100,
      isBlank: false,
      horizontalOverflowPx: 0,
      skippedCtas: [],
    };
    const okVp = { ...blockedVp, viewport: 'mobile', status: 'ok' as const };

    const inc = scoreDraftIssues([], [blockedVp, okVp]);
    expect(inc.verdict).toBe('INCONCLUSIVE');
    expect(inc.partialBlock).toBe(true);
    expect(inc.score).toBe(100);

    const allBlocked = scoreDraftIssues([], [blockedVp]);
    expect(allBlocked.verdict).toBe('INCONCLUSIVE');
    expect(allBlocked.score).toBeNull();
  });

  it('GOLDEN SNAPSHOT: /dex-demo yields Score 27/100, BLOCK, Raw -76, Capped -73, and { P0: 1, P1: 4, P2: 2 }', async () => {
    const env = createVirtualDemoEnvironment();
    const target = buildSingleCheckTarget(`${MAIN_ORIGIN}/dex-demo`, {
      lang: 'zh',
      extraRpcUrls: [`${AUX_ORIGIN}/v2/demoSecretKey123456`],
    });
    target.web3.walletTriggerSelector = "[data-testid='connect-wallet-btn']";

    const { report } = await inspectTarget(target, {
      browser,
      stabilizeWaitMs: 300,
      beforeContextAuthRoute: env.mountOnContext,
      fetchFn: env.virtualFetch,
    });

    expect(report.verdict).toBe('BLOCK');
    expect(report.score).toBe(27);
    expect(report.counts).toEqual({ P0: 1, P1: 4, P2: 2 });
    expect(report.deductionSummary.rawTotal).toBe(76);
    expect(report.deductionSummary.cappedTotal).toBe(73);
    expect(report.deductionSummary.byCategory.web3_rpc_issue).toEqual({
      raw: 33,
      capped: 30,
      cap: 30,
    });

    // Wallet cross-viewport conditional rendering check
    expect(report.web3?.walletProbes.desktop?.status).toBe('passed');
    expect(report.web3?.walletProbes.mobile?.status).toBe('skipped');

    // Links check: 8 checked, 2 dead (404), 1 unverified (403)
    expect(report.links.sourceViewport).toBe('desktop');
    expect(report.links.checkedCount).toBe(8);
    expect(report.links.deadLinks).toHaveLength(2);
    expect(report.links.unverifiedLinks).toHaveLength(1);

    // Deterministic issue structure snapshot
    const deterministicIssues = report.issues.map((i) => ({
      id: i.id,
      severity: i.severity,
      category: i.category,
      viewport: i.viewport,
      occurrences: i.occurrences,
    }));

    expect(deterministicIssues).toEqual([
      {
        id: 'ISS-01',
        severity: 'P0',
        category: 'web3_rpc_issue',
        viewport: 'web3',
        occurrences: 3,
      },
      {
        id: 'ISS-02',
        severity: 'P1',
        category: 'console_or_page_error',
        viewport: 'mobile',
        occurrences: 1,
      },
      {
        id: 'ISS-03',
        severity: 'P1',
        category: 'layout_overflow',
        viewport: 'mobile',
        occurrences: 1,
      },
      {
        id: 'ISS-04',
        severity: 'P1',
        category: 'cta_occluded',
        viewport: 'mobile',
        occurrences: 1,
      },
      {
        id: 'ISS-05',
        severity: 'P1',
        category: 'dead_link',
        viewport: 'global',
        occurrences: 2,
      },
      {
        id: 'ISS-06',
        severity: 'P2',
        category: 'unverified_link',
        viewport: 'global',
        occurrences: 1,
      },
      {
        id: 'ISS-07',
        severity: 'P2',
        category: 'web3_rpc_issue',
        viewport: 'web3',
        occurrences: 1,
      },
    ]);

    // Zero secret leakage in serialized report
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('demoSecretKey123456');
  });
});
