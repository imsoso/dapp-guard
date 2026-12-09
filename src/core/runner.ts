import type { Browser, BrowserContext, Page } from 'playwright';
import { createIsolatedViewportContext, installSameOriginAuthRouting } from './browser.js';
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
  type PassiveViewportHandle,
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

export const DEFAULT_COLLECTION_BUDGET_MS = 19_000;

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
  collectionBudgetMs?: number;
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
  context?: BrowserContext;
  page?: Page;
  runtime?: RuntimeCollectorHandle;
  passiveRpc?: PassiveViewportHandle;
  status: ViewportStatus;
  statusReason?: string;
  loadTimeMs: number;
  layout?: LayoutInspectionResult;
  pageWedged?: boolean;
  extractedLinks: ExtractedLinkCandidate[];
}

function classifyNavigationError(
  err: unknown,
  signalAborted = false,
): { status: ViewportStatus; reason: string } {
  const name = (err as Error)?.name ?? '';
  const msg = (err as Error)?.message ?? String(err);
  if (signalAborted || name === 'TimeoutError' || /Timeout\s+\d+ms\s+exceeded|timed?\s*out/i.test(msg)) {
    return { status: 'timeout', reason: redactText(msg) };
  }
  return { status: 'error', reason: redactText(msg) };
}

async function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallbackValue: T,
): Promise<T> {
  if (timeoutMs <= 0) return fallbackValue;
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

async function sleepBounded(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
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
 * Synthesizes a deterministic P0 BLOCK TargetReport when an unexpected target-level exception occurs,
 * ensuring batch `preflight run` never loses sibling target reports.
 */
export function buildTargetFatalErrorResult(
  target: ResolvedTargetConfig,
  err: unknown,
  durationMs = 0,
): TargetRunResult {
  const reason = redactText((err as Error)?.message ?? String(err));
  const viewportsRecord: Record<string, ViewportSnapshot> = {};
  const viewportOutcomes: ViewportRawOutcome[] = [];

  for (const vp of target.viewports) {
    const snapshot: ViewportSnapshot = {
      viewport: vp.name,
      width: vp.width,
      height: vp.height,
      status: 'error',
      statusReason: reason,
      loadTimeMs: durationMs,
      isBlank: false,
      horizontalOverflowPx: 0,
      skippedCtas: [],
    };
    viewportsRecord[vp.name] = snapshot;
    viewportOutcomes.push({
      snapshot,
      runtime: {
        pageErrors: [],
        consoleErrors: [],
        coreAssetFailures: [],
        otherResourceFailures: [],
      },
    });
  }

  const links = {
    sourceViewport: null,
    skippedReason: 'no_ok_viewport' as const,
    checkedCount: 0,
    truncatedCount: 0,
    deadLinks: [],
    unverifiedLinks: [],
  };

  const scored = evaluateAndScoreInspection({
    lang: target.lang,
    rpcLatencyWarnMs: target.rpcLatencyWarnMs,
    viewportOutcomes,
    links,
  });

  return {
    report: {
      targetId: target.id,
      name: target.name,
      redactedUrl: redactUrl(target.url),
      type: target.type,
      lang: target.lang,
      checkedAt: new Date().toISOString(),
      durationMs,
      verdict: scored.verdict,
      partialBlock: scored.partialBlock,
      score: scored.score,
      deductionSummary: scored.deductionSummary,
      counts: scored.counts,
      viewports: viewportsRecord,
      links,
      issues: scored.issues,
      aiDiagnosis: {
        enabled: false,
        visionIncluded: false,
        status: 'skipped',
        topFixes: [],
      },
    },
    artifacts: { screenshotsByViewport: {} },
  };
}

/**
 * Orchestrates a single target within a strict 19.0s global collection deadline + 6.0s independent AI budget.
 */
export async function inspectTarget(
  target: ResolvedTargetConfig,
  options: InspectTargetOptions,
): Promise<TargetRunResult> {
  const startedAt = Date.now();
  const collectionBudgetMs = Math.max(500, options.collectionBudgetMs ?? DEFAULT_COLLECTION_BUDGET_MS);
  const collectionDeadline = startedAt + collectionBudgetMs;
  const collectionController = new AbortController();
  const collectionTimer = setTimeout(() => collectionController.abort(), collectionBudgetMs);
  const remainingCollectionMs = () => Math.max(0, collectionDeadline - Date.now());

  const stabilizeWaitMs = options.stabilizeWaitMs ?? 1000;
  const criticalSelectorWaitMs = options.criticalSelectorWaitMs ?? 1500;
  const passiveWeb3 = new PassiveWeb3Aggregator();
  const knownRpcUrls = target.web3.rpcEndpoints.map((r) => r.url);
  const createdContexts: BrowserContext[] = [];

  try {
    // Stage A: Parallel viewports navigation + stabilization || Parallel active RPC probes (<= 7.5s)
    const activeRpcCap = Math.min(7500, Math.max(150, remainingCollectionMs() - 200));
    const activeRpcPromise = target.web3.enabled
      ? probeActiveRpcEndpoints(target.web3.rpcEndpoints, {
          fetchFn: options.fetchFn,
          totalEndpointTimeoutMs: activeRpcCap,
          outerSignal: collectionController.signal,
        })
      : Promise.resolve([]);

    const sessionsPromise = Promise.all(
      target.viewports.map(async (vp): Promise<ActiveViewportSession> => {
        const vpStart = Date.now();
        let context: BrowserContext | undefined;
        let runtime: RuntimeCollectorHandle | undefined;
        let passiveHandle: PassiveViewportHandle | undefined;

        try {
          if (collectionController.signal.aborted || remainingCollectionMs() <= 100) {
            return {
              config: vp,
              status: 'timeout',
              statusReason: '19s collection budget exhausted before viewport navigation started',
              loadTimeMs: Date.now() - vpStart,
              extractedLinks: [],
            };
          }

          if (options.beforeContextAuthRoute) {
            const targetOrigin = new URL(target.url).origin;
            context = await options.browser.newContext({
              viewport: { width: vp.width, height: vp.height },
              isMobile: vp.isMobile,
              hasTouch: vp.isMobile,
              deviceScaleFactor: 1,
              ...(target.auth?.storageStatePath
                ? { storageState: target.auth.storageStatePath }
                : {}),
              ...(target.auth?.httpCredentials
                ? {
                    httpCredentials: {
                      username: target.auth.httpCredentials.username,
                      password: target.auth.httpCredentials.password,
                      origin: targetOrigin,
                    },
                  }
                : {}),
            });
            createdContexts.push(context);
            await options.beforeContextAuthRoute(context);
            await installSameOriginAuthRouting(context, target.url, target.auth?.extraHTTPHeaders);
          } else {
            context = await createIsolatedViewportContext(
              options.browser,
              target.url,
              vp,
              target.auth,
            );
            createdContexts.push(context);
          }

          const page = await context.newPage();
          runtime = attachRuntimeCollector(page, {
            targetUrl: target.url,
            ignoreConsolePatterns: target.ignoreConsolePatterns,
            ignoreUrlPatterns: target.ignoreUrlPatterns,
            knownRpcUrls,
          });

          if (target.web3.enabled) {
            passiveHandle = passiveWeb3.attachToPage(page, {
              viewportName: vp.name,
              ignoreUrlPatterns: target.ignoreUrlPatterns,
            });
          }

          const navTimeout = Math.max(
            250,
            Math.min(target.timeoutMs, Math.max(250, remainingCollectionMs() - 400)),
          );
          const mainResp = await page.goto(target.url, {
            waitUntil: 'domcontentloaded',
            timeout: navTimeout,
          });

          const stabBudget = Math.min(stabilizeWaitMs, Math.max(0, remainingCollectionMs() - 600));
          if (stabBudget > 0) {
            await sleepBounded(stabBudget, collectionController.signal);
          }

          const critBudget = Math.min(
            criticalSelectorWaitMs,
            Math.max(0, remainingCollectionMs() - 500),
          );
          if (target.criticalSelectors.length > 0 && critBudget > 0 && !collectionController.signal.aborted) {
            await Promise.race([
              Promise.allSettled(
                target.criticalSelectors.map((sel) =>
                  page.locator(sel).first().waitFor({ state: 'attached', timeout: critBudget }),
                ),
              ),
              sleepBounded(critBudget, collectionController.signal),
            ]);
          }

          const loadTimeMs = Date.now() - vpStart;
          const waf = await withBoundedTimeout(
            detectWafChallenge(page, mainResp),
            Math.min(1000, Math.max(150, remainingCollectionMs())),
            { blocked: false },
          );
          if (waf.blocked) {
            runtime.pauseCollection();
            passiveHandle?.pauseCollection();
            return {
              config: vp,
              context,
              page,
              runtime,
              passiveRpc: passiveHandle,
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
            passiveHandle?.pauseCollection();
            return {
              config: vp,
              context,
              page,
              runtime,
              passiveRpc: passiveHandle,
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
            passiveRpc: passiveHandle,
            status: 'ok',
            loadTimeMs,
            extractedLinks: [],
          };
        } catch (err) {
          runtime?.pauseCollection();
          passiveHandle?.pauseCollection();
          const classified = classifyNavigationError(err, collectionController.signal.aborted);
          return {
            config: vp,
            context,
            runtime,
            passiveRpc: passiveHandle,
            status: classified.status,
            statusReason: classified.reason,
            loadTimeMs: Date.now() - vpStart,
            extractedLinks: [],
          };
        }
      }),
    );

    const [sessions, activeRpcs] = await Promise.all([sessionsPromise, activeRpcPromise]);

    // Stage B: Parallel DOM geometry inspection, first-fold clean + red-box screenshots, and link extraction
    await Promise.all(
      sessions.map(async (sess) => {
        if (sess.status !== 'ok' || !sess.page) return;

        const layoutStageCap = Math.min(2800, Math.max(0, remainingCollectionMs() - 120));
        const layoutDeadline = Date.now() + layoutStageCap;

        if (layoutStageCap > 80 && !collectionController.signal.aborted) {
          // inspectViewportLayout manages its own sub-step deadlines and preserves partial findings/screenshots;
          // outer +400ms safety guard only triggers if the renderer process itself wedges at the IPC level.
          const layoutRes = await withBoundedTimeout<LayoutInspectionResult | 'IPC_WEDGED'>(
            inspectViewportLayout(sess.page, {
              viewportName: sess.config.name,
              criticalSelectors: target.criticalSelectors,
              lang: target.lang,
              outputDir: options.outputDir,
              captureScreenshots: true,
              deadlineMs: layoutDeadline,
            }),
            layoutStageCap + 400,
            'IPC_WEDGED',
          );

          if (layoutRes === 'IPC_WEDGED') {
            sess.pageWedged = true;
          } else {
            sess.layout = layoutRes;
            if (layoutRes.pageWedged) {
              sess.pageWedged = true;
            }
          }
        }

        if (!sess.pageWedged && remainingCollectionMs() > 120 && !collectionController.signal.aborted) {
          sess.extractedLinks = await withBoundedTimeout(
            extractLinksFromPage(sess.page, target.maxLinksToCheck),
            Math.min(800, Math.max(100, remainingCollectionMs() - 60)),
            [],
          );
        }

        // Freeze load-time runtime & passive RPC errors before Stage C wallet probing mutates the page
        sess.runtime?.pauseCollection();
        sess.passiveRpc?.pauseCollection();
      }),
    );

    // Stage C: Wallet modal click probe || Dead-link scanning with viewport fallback (strictly within remaining 19s budget)
    const firstOkLinkSession =
      sessions.find((s) => s.status === 'ok' && !s.pageWedged) ??
      sessions.find((s) => s.status === 'ok');

    const stageCBudgetMs = Math.max(0, Math.min(4500, remainingCollectionMs() - 60));

    const linksPromise = scanExtractedLinks({
      targetUrl: target.url,
      sourceViewport: firstOkLinkSession ? firstOkLinkSession.config.name : null,
      candidates: firstOkLinkSession ? firstOkLinkSession.extractedLinks : [],
      auth: target.auth,
      sameOriginTimeoutMs: target.sameOriginLinkTimeoutMs,
      crossOriginTimeoutMs: target.crossOriginLinkTimeoutMs,
      totalBudgetMs: stageCBudgetMs,
      fetchFn: options.fetchFn,
      outerSignal: collectionController.signal,
    });

    const walletBudgetMs = Math.max(0, Math.min(2800, stageCBudgetMs));
    const healthyUnwedgedViewports = sessions
      .filter((s) => s.status === 'ok' && s.page !== undefined && !s.pageWedged)
      .map((s) => ({ viewportName: s.config.name, page: s.page! }));

    const walletPromise = target.web3.enabled
      ? probeWalletAcrossViewports(healthyUnwedgedViewports, target.web3, {
          ignoreConsolePatterns: target.ignoreConsolePatterns,
          outputDir: options.outputDir,
          budgetMs: walletBudgetMs,
          deadlineMs: Date.now() + walletBudgetMs,
          signal: collectionController.signal,
        })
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

      const statusReason =
        sess.statusReason ??
        (sess.pageWedged
          ? 'Page main thread became unresponsive during layout evaluation (partial report)'
          : sess.layout?.partialTimedOut
            ? 'Partial layout check truncated at stage budget'
            : undefined);

      const snapshot: ViewportSnapshot = {
        viewport: vpName,
        width: sess.config.width,
        height: sess.config.height,
        status: sess.status,
        statusReason,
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
        runtime: sess.runtime?.snapshot() ?? {
          pageErrors: [],
          consoleErrors: [],
          coreAssetFailures: [],
          otherResourceFailures: [],
        },
      });
    }

    let web3Result: Web3ProbeResult | undefined;
    if (target.web3.enabled) {
      await passiveWeb3.flush(Math.min(250, remainingCollectionMs()));
      const passiveSummary = passiveWeb3.summarize();
      const mergedWalletProbes = { ...(walletOutcome?.walletProbes ?? {}) };
      for (const sess of sessions) {
        if (sess.status === 'ok' && sess.pageWedged && !mergedWalletProbes[sess.config.name]) {
          mergedWalletProbes[sess.config.name] = {
            viewport: sess.config.name,
            status: 'failed',
            triggerSelector: target.web3.walletTriggerSelector,
            modalDetected: false,
            newPageErrors: 0,
            newConsoleErrors: 0,
            notes: 'Skipped/failed because page main thread timed out during layout stage',
          };
        }
      }

      web3Result = {
        activeRpcs,
        interceptedRpcGroups: passiveSummary.groups,
        wsErrorCount: passiveSummary.wsErrorCount,
        walletProbes: mergedWalletProbes,
      };
    }

    const scored = evaluateAndScoreInspection({
      lang: target.lang,
      rpcLatencyWarnMs: target.rpcLatencyWarnMs,
      viewportOutcomes,
      links: linksReport,
      web3: web3Result,
      explicitWalletTriggerMissingEverywhere: walletOutcome?.explicitTriggerMissingEverywhere,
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
    clearTimeout(collectionTimer);
    await Promise.allSettled(
      createdContexts.map((ctx) => withBoundedTimeout(ctx.close(), 1200, undefined)),
    );
  }
}
