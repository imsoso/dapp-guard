import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserContext } from 'playwright';
import {
  createDemoState,
  handleAuxRequest,
  handleMainRequest,
  type DemoServerState,
} from '../demo/server.js';
import { buildAiSafePayload, generateAiDiagnosis } from '../src/ai/client.js';
import { runCli } from '../src/cli.js';

const MAIN_ORIGIN = 'http://127.0.0.1:4173';
const AUX_ORIGIN = 'http://127.0.0.1:4174';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createOfflineCliTransport() {
  const state: DemoServerState = createDemoState();

  async function dispatch(
    urlStr: string,
    method: string,
    headers: Record<string, string>,
    bodyBuf?: Buffer,
  ) {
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

  async function beforeContextAuthRoute(context: BrowserContext): Promise<void> {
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

  const fetchFn: typeof fetch = async (input, init) => {
    if (init?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? 'GET';
    const rawHeaders: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          rawHeaders[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) rawHeaders[k] = v;
      } else {
        Object.assign(rawHeaders, init.headers);
      }
    }
    const bodyBuf =
      typeof init?.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : undefined;

    const workPromise = dispatch(urlStr, method, rawHeaders, bodyBuf);

    const out = init?.signal
      ? await Promise.race([
          workPromise,
          new Promise<never>((_, rejectAbort) => {
            init.signal!.addEventListener(
              'abort',
              () => rejectAbort(new DOMException('The operation was aborted.', 'AbortError')),
              { once: true },
            );
          }),
        ])
      : await workPromise;

    const bodyForResponse =
      out.status === 204 || method === 'HEAD' ? null : new Uint8Array(out.body);
    return new Response(bodyForResponse, {
      status: out.status,
      headers: out.headers,
    });
  };

  return { state, beforeContextAuthRoute, fetchFn };
}

describe('Phase 5 — AI allowlist, <600KB offline HTML/MD/JSON reporters, and CLI exit codes (0/1/2)', () => {
  it('masks target domain, sibling subdomains, bare hostnames, and secrets in AiSafePayload', () => {
    const sampleReport = {
      targetId: 'acme',
      name: 'Acme Staging',
      redactedUrl: 'https://app.pr-128.staging.acme.io/swap',
      type: 'web3-dapp' as const,
      lang: 'en' as const,
      checkedAt: '2026-12-08T10:00:00Z',
      durationMs: 2100,
      verdict: 'BLOCK' as const,
      partialBlock: false,
      score: 60,
      deductionSummary: { rawTotal: 40, cappedTotal: 40, byCategory: {} },
      counts: { P0: 1, P1: 1, P2: 0 },
      viewports: {},
      links: {
        sourceViewport: 'desktop',
        checkedCount: 2,
        truncatedCount: 0,
        deadLinks: [],
        unverifiedLinks: [],
      },
      issues: [
        {
          id: 'ISS-01',
          severity: 'P0' as const,
          category: 'web3_rpc_issue' as const,
          viewport: 'web3',
          occurrences: 2,
          rawPointsDeducted: 30,
          title: 'RPC error on api.pr-128.staging.acme.io',
          redactedDetail:
            'Failed calling https://ws.pr-128.staging.acme.io/v2/demoSecretKey123456789 with Authorization: Bearer secretJwt999 from app.pr-128.staging.acme.io',
        },
      ],
      aiDiagnosis: { enabled: false, visionIncluded: false, status: 'skipped' as const, topFixes: [] },
    };

    const safePayload = buildAiSafePayload(
      sampleReport,
      'https://app.pr-128.staging.acme.io/swap',
    );
    const json = JSON.stringify(safePayload);

    expect(json).not.toContain('acme.io');
    expect(json).not.toContain('demoSecretKey');
    expect(json).not.toContain('secretJwt999');
    expect(safePayload.issues[0]?.title).toBe('RPC error on <TARGET_HOST>');
    expect(safePayload.issues[0]?.hostMaskedDetail).toContain('https://<TARGET_HOST>/v2/<REDACTED>');
    expect(safePayload.issues[0]?.hostMaskedDetail).toContain('Bearer <REDACTED>');
  });

  it('degrades gracefully to degraded_timeout_or_error when LLM exceeds AbortController timeout', async () => {
    const transport = createOfflineCliTransport();
    const dummyReport = {
      targetId: 't1',
      name: 'Slow AI Test',
      redactedUrl: `${MAIN_ORIGIN}/dex-demo`,
      type: 'web3-dapp' as const,
      lang: 'en' as const,
      checkedAt: new Date().toISOString(),
      durationMs: 1000,
      verdict: 'WARN' as const,
      partialBlock: false,
      score: 90,
      deductionSummary: { rawTotal: 10, cappedTotal: 10, byCategory: {} },
      counts: { P0: 0, P1: 1, P2: 0 },
      viewports: {},
      links: {
        sourceViewport: 'desktop',
        checkedCount: 0,
        truncatedCount: 0,
        deadLinks: [],
        unverifiedLinks: [],
      },
      issues: [],
      aiDiagnosis: { enabled: false, visionIncluded: false, status: 'skipped' as const, topFixes: [] },
    };

    // "mock-slow" sleeps 6200ms in demo server; 200ms AbortController timeout triggers fast degradation
    const degraded = await generateAiDiagnosis(
      dummyReport,
      `${MAIN_ORIGIN}/dex-demo`,
      { screenshotsByViewport: {} },
      {
        enabled: true,
        vision: false,
        apiKey: 'offline-key',
        baseUrl: `${AUX_ORIGIN}/v1`,
        model: 'mock-slow',
        timeoutMs: 200,
        fetchFn: transport.fetchFn,
      },
    );

    expect(degraded.status).toBe('degraded_timeout_or_error');
    expect(degraded.topFixes).toEqual([]);
  });

  it('returns exit code 1 on --no-ai --ai-vision flag conflict and when Chromium is missing', async () => {
    const errors: string[] = [];
    const conflictCode = await runCli(
      ['node', 'preflight', 'check', `${MAIN_ORIGIN}/dex-demo`, '--no-ai', '--ai-vision'],
      { errLog: (s) => errors.push(s), enableSpinner: false },
    );
    expect(conflictCode).toBe(1);
    expect(errors.join('\n')).toContain('--no-ai');

    const browserErrors: string[] = [];
    const missingBrowserCode = await runCli(
      ['node', 'preflight', 'check', `${MAIN_ORIGIN}/clean-saas`, '--no-ai'],
      {
        browserOptions: {
          executablePath: '/nonexistent/chromium-binary',
          allowSystemChromeFallback: false,
        },
        errLog: (s) => browserErrors.push(s),
        enableSpinner: false,
      },
    );
    expect(missingBrowserCode).toBe(1);
    expect(browserErrors.join('\n')).toContain('preflight setup');
  });

  it('returns exit code 0 with yellow INCONCLUSIVE warning without --strict, and exit code 2 with --strict', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'preflight-waf-'));
    tempDirs.push(outDir);
    const transport = createOfflineCliTransport();
    const logs: string[] = [];

    const nonStrictCode = await runCli(
      ['node', 'preflight', 'check', `${MAIN_ORIGIN}/turnstile-200`, '--no-ai', '--out', outDir],
      {
        beforeContextAuthRoute: transport.beforeContextAuthRoute,
        fetchFn: transport.fetchFn,
        stabilizeWaitMs: 100,
        log: (s) => logs.push(s),
        enableSpinner: false,
      },
    );
    expect(nonStrictCode).toBe(0);
    expect(logs.join('\n')).toContain('INCONCLUSIVE');

    const strictCode = await runCli(
      [
        'node',
        'preflight',
        'check',
        `${MAIN_ORIGIN}/turnstile-200`,
        '--no-ai',
        '--strict',
        '--out',
        join(outDir, 'strict'),
      ],
      {
        beforeContextAuthRoute: transport.beforeContextAuthRoute,
        fetchFn: transport.fetchFn,
        stabilizeWaitMs: 100,
        log: () => {},
        enableSpinner: false,
      },
    );
    expect(strictCode).toBe(2);
  });

  it('FULL OFFLINE E2E: CLI check on /dex-demo with Mock LLM generates <600KB report.html, report.md, report.json with 27/100 BLOCK', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'preflight-e2e-'));
    tempDirs.push(outDir);
    const transport = createOfflineCliTransport();
    const logs: string[] = [];

    const env = {
      DEMO_RPC_URL: `${AUX_ORIGIN}/v2/demoSecretKey123456`,
      PREFLIGHT_AI_API_KEY: 'offline-demo-key',
      PREFLIGHT_AI_BASE_URL: `${AUX_ORIGIN}/v1`,
      PREFLIGHT_AI_MODEL: 'mock-gpt-4o-mini',
    };

    const code = await runCli(
      [
        'node',
        'preflight',
        'check',
        `${MAIN_ORIGIN}/dex-demo`,
        '--rpc',
        '$DEMO_RPC_URL',
        '--lang',
        'zh',
        '--strict',
        '--out',
        outDir,
      ],
      {
        env,
        beforeContextAuthRoute: transport.beforeContextAuthRoute,
        fetchFn: transport.fetchFn,
        stabilizeWaitMs: 300,
        log: (s) => logs.push(s),
        enableSpinner: false,
      },
    );

    // BLOCK + --strict => exit code 2
    expect(code).toBe(2);

    // Verify AI request received by Mock LLM has <TARGET_HOST> and <REDACTED>
    const aiSentStr = JSON.stringify(transport.state.lastAiRequestBody);
    expect(aiSentStr).not.toContain('demoSecretKey123456');
    expect(aiSentStr).not.toContain('127.0.0.1:4173');

    // Verify generated report.html (< 600KB, self-contained base64 images, interactive toggle)
    const htmlPath = join(outDir, 'report.html');
    const mdPath = join(outDir, 'report.md');
    const jsonPath = join(outDir, 'report.json');

    const htmlStat = await stat(htmlPath);
    expect(htmlStat.size).toBeGreaterThan(10_000);
    expect(htmlStat.size).toBeLessThan(600 * 1024);

    const htmlText = await readFile(htmlPath, 'utf8');
    expect(htmlText).toContain('data:image/jpeg;base64,');
    expect(htmlText).toContain('data-mode="annotated"');
    expect(htmlText).toContain('data-mode="clean"');
    expect(htmlText).toContain('27');
    expect(htmlText).not.toContain('demoSecretKey123456');

    const mdText = await readFile(mdPath, 'utf8');
    expect(mdText).toContain('27 / 100');
    expect(mdText).toContain('ISS-01');
    expect(mdText).not.toContain('demoSecretKey123456');

    const jsonReport = JSON.parse(await readFile(jsonPath, 'utf8'));
    const targetRep = jsonReport.targets[0];
    expect(targetRep.score).toBe(27);
    expect(targetRep.verdict).toBe('BLOCK');
    expect(targetRep.aiDiagnosis.status).toBe('ok');
    expect(targetRep.aiDiagnosis.executiveSummary).toContain('429');

    // Also verify batch `run` mode using targets.json
    const cfgPath = join(outDir, 'targets.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        targets: [
          {
            id: 'clean-saas',
            name: 'AcmeCloud SaaS',
            url: `${MAIN_ORIGIN}/clean-saas`,
            type: 'saas',
          },
        ],
      }),
      'utf8',
    );

    const runCode = await runCli(
      ['node', 'preflight', 'run', '-c', cfgPath, '--no-ai', '--strict', '--out', join(outDir, 'run-out')],
      {
        beforeContextAuthRoute: transport.beforeContextAuthRoute,
        fetchFn: transport.fetchFn,
        stabilizeWaitMs: 150,
        log: () => {},
        enableSpinner: false,
      },
    );
    expect(runCode).toBe(0);
  });
});
