import type { Browser, BrowserContext, Page } from 'playwright';
import { createIsolatedViewportContext } from './browser.js';
import { evaluateAndScoreInspection, type ViewportRawOutcome } from './scorer.js';
import { inspectViewportLayout, type LayoutInspectionResult } from '../detectors/layout.js';
import {
  extractLinksFromPage,
  scanExtractedLinks,
  type ExtractedLinkCandidate,
} from '../detectors/links.js';
import { attachRuntimeCollector, type RuntimeCollectorHandle } from '../detectors/runtime.js';
import { detectWafChallenge } from '../detectors/waf.js';
import {
  PassiveWeb3Aggregator,
  probeActiveRpcEndpoints,
  probeWalletAcrossViewports,
} from '../detectors/web3.js';
import type {
  AiDiagnosis,
  ResolvedTargetConfig,
  TargetReport,
  ViewportConfig,
  ViewportSnapshot,
  ViewportStatus,
  Web3ProbeResult,
} from '../types.js';
import { redactText, redactUrl } from '../utils/redact.js';

export interface ViewportBuffers {
  cleanJpeg?: Buffer;
  annotatedJpeg?: Buffer;
  walletModalJpeg?: Buffer;
}

export interface TargetInspectionArtifacts {
  screenshotsByViewport: Record<string, ViewportBuffers>;
}

export interface TargetRunResult {
  report: TargetReport;
  artifacts: TargetInspectionArtifacts;
}

export type AiDiagnosisHook = (
  preliminaryReport: TargetReport,
  rawTargetUrl: string,
  artifacts: TargetInspectionArtifacts,
) => Promise<AiDiagnosis>;

export interface InspectTargetOptions {
  browser: Browser;
  outputDir?: string;
  stabilizeWaitMs?: number;
  criticalSelectorWaitMs?: number;
  fetchFn?: typeof fetch;
  /**
   * Optional hook invoked on newly created BrowserContext BEFORE same-origin auth routing
   * (useful for mounting offline virtual transports in sandboxed tests).
   */
  beforeContextAuthRoute?: (context: BrowserContext) => Promise<void>;
  aiDiagnoseHook?: AiDiagnosisHook;
}

interface ActiveViewportSession {
  config: ViewportConfig;
  context: BrowserContext;
  page?: Page;
  runtime: RuntimeCollectorHandle;
  status: ViewportStatus;
  statusReason?: string;
  loadTimeMs: number;
  layout?: LayoutInspectionResult;
  extractedLinks: ExtractedLinkCandidate[];
}

function classifyNavigationError(err: unknown): { status: ViewportStatus; reason: string } {
  const name = (err as Error)?.name ?? '';
  const msg = (err as Error)?.message ?? String(err);
  if (name === 'TimeoutError' || /Timeout\s+\d+ms\s+exceeded/i.test(msg)) {
    return { status: 'timeout', reason: redactText(msg) };
  }
  return { status: 'error', reason: redactText(msg) };
}

async function withStageTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallbackValue: T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolveFallback) => {
        timer = setTimeout(() => resolveFallback(fallbackValue), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Orchestrates a single target within the strict 19.0s collection budget + 6.0s independent AI budget.
 */
export async function inspectTarget(
  target: ResolvedTargetConfig,
  options: InspectTargetOptions,
): Promise<TargetRunResult> {
  const startedAt = Date.now();
  const stabilizeWaitMs = options.stabilizeWaitMs ?? 1000;
  const criticalSelectorWaitMs = options.criticalSelectorWaitMs ?? 1500;
  const passiveWeb3 = new PassiveWeb3Aggregator();
  const knownRpcUrls = target.web3.rpcEndpoints.map((r) => r.url);

  // Stage A (<= 11.5s): Parallel viewports navigation + stabilization || Parallel active RPC probes (<= 7.5s)
  const activeRpcPromise = target.web3.enabled
    ? probeActiveRpcEndpoints(target.web3.rpcEndpoints, { fetchFn: options.fetchFn })
    : Promise.resolve([]);

  const sessionsPromise = Promise.all(
    target.viewports.map(async (vp): Promise<ActiveViewportSession> => {
      const vpStart = Date.now();
      let context: BrowserContext;
      if (options.beforeContextAuthRoute) {
        // When an offline mock transport is mounted, register transport FIRST so LIFO auth route runs before it
        context = await options.browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          isMobile: vp.isMobile,
          hasTouch: vp.isMobile,
          deviceScaleFactor: 1,
        });
        await options.beforeContextAuthRoute(context);
        const { installSameOriginAuthRouting } = await import('./browser.js');
        await installSameOriginAuthRouting(context, target.url, target.auth?.extraHTTPHeaders);
      } else {
        context = await createIsolatedViewportContext(
          options.browser,
          target.url,
          vp,
          target.auth,
        );
      }

      const page = await context.newPage();
      const runtime = attachRuntimeCollector(page, {
        targetUrl: target.url,
        ignoreConsolePatterns: target.ignoreConsolePatterns,
        ignoreUrlPatterns: target.ignoreUrlPatterns,
        knownRpcUrls,
      });

      if (target.web3.enabled) {
        passiveWeb3.attachToPage(page);
      }

      const navTimeout = Math.min(target.timeoutMs, 11000);
      try {
        const mainResp = await page.goto(target.url, {
          waitUntil: 'domcontentloaded',
          timeout: navTimeout,
        });

        if (stabilizeWaitMs > 0) {
          await page.waitForTimeout(stabilizeWaitMs);
        }

        if (target.criticalSelectors.length > 0 && criticalSelectorWaitMs > 0) {
          await Promise.race([
            Promise.allSettled(
              target.criticalSelectors.map((sel) =>
                page.locator(sel).first().waitFor({ state: 'attached', timeout: criticalSelectorWaitMs }),
              ),
            ),
            page.waitForTimeout(criticalSelectorWaitMs),
          ]);
        }

        const loadTimeMs = Date.now() - vpStart;
        const waf = await detectWafChallenge(page, mainResp);
        if (waf.blocked) {
          runtime.pauseCollection();
          return {
            config: vp,
            context,
            page,
            runtime,
            status: 'blocked',
            statusReason: waf.reason,
            loadTimeMs,
            extractedLinks: [],
          };
        }

        if (
          mainResp &&
          (mainResp.status() === 404 || mainResp.status() === 410 || mainResp.status() >= 500)
        ) {
          runtime.pauseCollection();
          return {
            config: vp,
            context,
            page,
            runtime,
            status: 'error',
            statusReason: `Main document returned HTTP ${mainResp.status()}`,
            loadTimeMs,
            extractedLinks: [],
          };
        }

        return {
          config: vp,
          context,
          page,
          runtime,
          status: 'ok',
          loadTimeMs,
          extractedLinks: [],
        };
      } catch (err) {
        runtime.pauseCollection();
        const classified = classifyNavigationError(err);
        return {
          config: vp,
          context,
          page,
          runtime,
          status: classified.status,
          statusReason: classified.reason,
          loadTimeMs: Date.now() - vpStart,
          extractedLinks: [],
        };
      }
    }),
  );

  const [sessions, activeRpcs] = await Promise.all([sessionsPromise, activeRpcPromise]);

  try {
    // Stage B (<= 2.5s): Parallel DOM geometry inspection, first-fold clean + red-box screenshots, and link extraction
    await Promise.all(
      sessions.map(async (sess) => {
        if (sess.status !== 'ok' || !sess.page) return;

        const layoutRes = await withStageTimeout<LayoutInspectionResult | undefined>(
          inspectViewportLayout(sess.page, {
            viewportName: sess.config.name,
            criticalSelectors: target.criticalSelectors,
            lang: target.lang,
            outputDir: options.outputDir,
            captureScreenshots: true,
          }),
          2500,
          undefined,
        );
        sess.layout = layoutRes;
        sess.extractedLinks = await extractLinksFromPage(sess.page, target.maxLinksToCheck);
        // Freeze load-time runtime errors before interactive wallet probing mutates the page
        sess.runtime.pauseCollection();
      }),
    );

    // Stage C (<= 4.5s): Wallet modal click probe (<= 2.0s) || Dead-link scanning with viewport fallback (<= 4.5s)
    const firstOkSession = sessions.find((s) => s.status === 'ok');
    const linksPromise = scanExtractedLinks({
      targetUrl: target.url,
      sourceViewport: firstOkSession ? firstOkSession.config.name : null,
      candidates: firstOkSession ? firstOkSession.extractedLinks : [],
      auth: target.auth,
      sameOriginTimeoutMs: target.sameOriginLinkTimeoutMs,
      crossOriginTimeoutMs: target.crossOriginLinkTimeoutMs,
      totalBudgetMs: 4500,
      fetchFn: options.fetchFn,
    });

    const walletPromise = target.web3.enabled
      ? withStageTimeout(
          probeWalletAcrossViewports(
            sessions
              .filter((s) => s.status === 'ok' && s.page !== undefined)
              .map((s) => ({ viewportName: s.config.name, page: s.page! })),
            target.web3,
            {
              ignoreConsolePatterns: target.ignoreConsolePatterns,
              outputDir: options.outputDir,
            },
          ),
          2200,
          {
            walletProbes: {},
            explicitTriggerMissingEverywhere: false,
            walletModalScreenshots: {},
          },
        )
      : Promise.resolve(undefined);

    const [linksReport, walletOutcome] = await Promise.all([linksPromise, walletPromise]);

    // Stage D (< 0.2s): Redaction + Deterministic Capped Scorer
    const screenshotsByViewport: Record<string, ViewportBuffers> = {};
    const viewportsRecord: Record<string, ViewportSnapshot> = {};
    const viewportOutcomes: ViewportRawOutcome[] = [];

    for (const sess of sessions) {
      const vpName = sess.config.name;
      screenshotsByViewport[vpName] = {
        cleanJpeg: sess.layout?.cleanScreenshotBuffer,
        annotatedJpeg: sess.layout?.annotatedScreenshotBuffer,
      };

      const snapshot: ViewportSnapshot = {
        viewport: vpName,
        width: sess.config.width,
        height: sess.config.height,
        status: sess.status,
        statusReason: sess.statusReason,
        loadTimeMs: sess.loadTimeMs,
        isBlank: sess.layout?.isBlank ?? false,
        horizontalOverflowPx: sess.layout?.horizontalOverflowPx ?? 0,
        skippedCtas: sess.layout?.skippedCtas ?? [],
        screenshotCleanFile: sess.layout?.screenshotCleanFile,
        screenshotAnnotatedFile: sess.layout?.screenshotAnnotatedFile,
        walletModalScreenshotFile: walletOutcome?.walletModalScreenshots[vpName],
      };

      viewportsRecord[vpName] = snapshot;
      viewportOutcomes.push({
        snapshot,
        layout: sess.layout,
        runtime: sess.runtime.snapshot(),
      });
    }

    let web3Result: Web3ProbeResult | undefined;
    if (target.web3.enabled) {
      await passiveWeb3.flush();
      const passiveSummary = passiveWeb3.summarize();
      web3Result = {
        activeRpcs,
        interceptedRpcGroups: passiveSummary.groups,
        wsErrorCount: passiveSummary.wsErrorCount,
        walletProbes: walletOutcome?.walletProbes ?? {},
      };
    }

    const scored = evaluateAndScoreInspection({
      lang: target.lang,
      rpcLatencyWarnMs: target.rpcLatencyWarnMs,
      viewportOutcomes,
      links: linksReport,
      web3: web3Result,
      explicitWalletTriggerMissingEverywhere:
        walletOutcome?.explicitTriggerMissingEverywhere,
      explicitWalletTriggerSelector: target.web3.walletTriggerSelector,
    });

    const artifacts: TargetInspectionArtifacts = {
      screenshotsByViewport,
    };

    const preliminaryReport: TargetReport = {
      targetId: target.id,
      name: target.name,
      redactedUrl: redactUrl(target.url),
      type: target.type,
      lang: target.lang,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      verdict: scored.verdict,
      partialBlock: scored.partialBlock,
      score: scored.score,
      deductionSummary: scored.deductionSummary,
      counts: scored.counts,
      viewports: viewportsRecord,
      links: linksReport,
      web3: web3Result,
      issues: scored.issues,
      aiDiagnosis: {
        enabled: false,
        visionIncluded: false,
        status: 'skipped',
        topFixes: [],
      },
    };

    // Stage E (<= 6.0s independent AI budget when enabled)
    if (options.aiDiagnoseHook) {
      preliminaryReport.aiDiagnosis = await options.aiDiagnoseHook(
        preliminaryReport,
        target.url,
        artifacts,
      );
      preliminaryReport.durationMs = Date.now() - startedAt;
    }

    return {
      report: preliminaryReport,
      artifacts,
    };
  } finally {
    await Promise.allSettled(sessions.map((s) => s.context.close()));
  }
}
