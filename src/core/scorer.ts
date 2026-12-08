import type { LayoutInspectionResult } from '../detectors/layout.js';
import type { RuntimeCollectorSnapshot } from '../detectors/runtime.js';
import { CORE_PASSIVE_READONLY_METHODS } from '../detectors/web3.js';
import type {
  CategoryDeduction,
  Issue,
  IssueCategory,
  IssueEvidence,
  Language,
  LinksReport,
  ReleaseVerdict,
  Severity,
  ViewportSnapshot,
  Web3ProbeResult,
} from '../types.js';
import { redactText } from '../utils/redact.js';

export const SEVERITY_WEIGHT: Record<Severity, number> = {
  P0: 30,
  P1: 10,
  P2: 3,
};

export const CATEGORY_CAP: Record<IssueCategory, number> = {
  navigation_or_blank_failure: 60,
  layout_overflow: 20,
  cta_occluded: 20,
  broken_image: 20,
  console_or_page_error: 20,
  network_failure: 20,
  dead_link: 10,
  unverified_link: 3,
  web3_rpc_issue: 30,
  web3_wallet_modal_issue: 30,
};

const SEVERITY_ORDER: Record<Severity, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

const CATEGORY_ORDER: Record<IssueCategory, number> = {
  navigation_or_blank_failure: 0,
  web3_wallet_modal_issue: 1,
  console_or_page_error: 2,
  layout_overflow: 3,
  cta_occluded: 4,
  broken_image: 5,
  network_failure: 6,
  dead_link: 7,
  unverified_link: 8,
  web3_rpc_issue: 9,
};

export type DraftIssue = Omit<Issue, 'id' | 'rawPointsDeducted'>;

export interface ViewportRawOutcome {
  snapshot: ViewportSnapshot;
  layout?: LayoutInspectionResult;
  runtime: RuntimeCollectorSnapshot;
}

export interface BuildAndScoreInput {
  lang: Language;
  rpcLatencyWarnMs: number;
  viewportOutcomes: ViewportRawOutcome[];
  links: LinksReport;
  web3?: Web3ProbeResult;
  explicitWalletTriggerMissingEverywhere?: boolean;
  explicitWalletTriggerSelector?: string;
}

export interface ScoredInspectionOutcome {
  issues: Issue[];
  counts: { P0: number; P1: number; P2: number };
  score: number | null;
  verdict: ReleaseVerdict;
  partialBlock: boolean;
  deductionSummary: {
    rawTotal: number;
    cappedTotal: number;
    byCategory: Partial<Record<IssueCategory, CategoryDeduction>>;
  };
}

function makeDraft(
  severity: Severity,
  category: IssueCategory,
  viewport: string,
  occurrences: number,
  title: string,
  detail: string,
  evidence?: IssueEvidence,
): DraftIssue {
  return {
    severity,
    category,
    viewport,
    occurrences,
    title: redactText(title),
    redactedDetail: redactText(detail),
    evidence,
  };
}

/**
 * Pure deterministic issue builder & capped scorer (Section 4.4 single source of truth).
 */
export function buildIssuesFromRawOutcomes(input: BuildAndScoreInput): DraftIssue[] {
  const zh = input.lang === 'zh';
  const drafts: DraftIssue[] = [];

  // 1. Per-viewport issues
  for (const vpOut of input.viewportOutcomes) {
    const { snapshot, layout, runtime } = vpOut;
    const vp = snapshot.viewport;

    // `blocked` is a viewport status, NOT an IssueCategory deduction item
    if (snapshot.status === 'blocked') {
      continue;
    }

    let triggeredNavOrBlankP0 = false;
    if (snapshot.status === 'timeout') {
      triggeredNavOrBlankP0 = true;
      drafts.push(
        makeDraft(
          'P0',
          'navigation_or_blank_failure',
          vp,
          1,
          zh ? `视口 ${vp} 页面导航加载超时` : `Viewport "${vp}" navigation timed out`,
          snapshot.statusReason ??
            (zh ? '页面在超时上限内未完成 domcontentloaded' : 'Navigation exceeded timeoutMs'),
        ),
      );
    } else if (snapshot.status === 'error') {
      triggeredNavOrBlankP0 = true;
      drafts.push(
        makeDraft(
          'P0',
          'navigation_or_blank_failure',
          vp,
          1,
          zh ? `视口 ${vp} 导航失败或渲染进程崩溃` : `Viewport "${vp}" navigation or renderer error`,
          snapshot.statusReason ?? (zh ? 'DNS/TLS/连接失败或页面崩溃' : 'Navigation or crash failure'),
        ),
      );
    } else if (snapshot.isBlank) {
      triggeredNavOrBlankP0 = true;
      drafts.push(
        makeDraft(
          'P0',
          'navigation_or_blank_failure',
          vp,
          1,
          zh ? `视口 ${vp} 加载后疑似白屏` : `Viewport "${vp}" rendered blank screen`,
          zh
            ? '页面无可见文本与交互节点（疑似 SPA Hydration 崩溃白屏）'
            : 'Body contains zero visible text or interactive elements after stabilization',
        ),
      );
    }

    // Uncaught PageErrors (P1) — skip duplicating if already P0 blank/crash
    if (!triggeredNavOrBlankP0 && runtime.pageErrors.length > 0) {
      const sample = runtime.pageErrors[0]!;
      drafts.push(
        makeDraft(
          'P1',
          'console_or_page_error',
          vp,
          runtime.pageErrors.length,
          zh
            ? `加载期未捕获 PageError: ${sample.slice(0, 68)}`
            : `Uncaught PageError during load: ${sample.slice(0, 68)}`,
          runtime.pageErrors.join('\n'),
        ),
      );
    }

    // Non-ignored console.error (P2)
    if (runtime.consoleErrors.length > 0) {
      const sample = runtime.consoleErrors[0]!;
      drafts.push(
        makeDraft(
          'P2',
          'console_or_page_error',
          vp,
          runtime.consoleErrors.length,
          zh
            ? `控制台报错 console.error (${runtime.consoleErrors.length} 条)`
            : `Console error (${runtime.consoleErrors.length}x): ${sample.slice(0, 60)}`,
          runtime.consoleErrors.join('\n'),
        ),
      );
    }

    if (layout) {
      // Horizontal overflow (P1, max 1 per viewport)
      if (layout.overflowTriggered) {
        const top = layout.overflowCulprits[0];
        const selectorList = layout.overflowCulprits.map((c) => c.selector).join(', ');
        drafts.push(
          makeDraft(
            'P1',
            'layout_overflow',
            vp,
            Math.max(1, layout.overflowCulprits.length),
            zh
              ? top
                ? `横向滚动溢出 ${layout.horizontalOverflowPx}px (${top.selector} 超出 clientWidth)`
                : `横向滚动溢出 ${layout.horizontalOverflowPx}px (页面级溢出)`
              : top
                ? `Horizontal overflow +${layout.horizontalOverflowPx}px (${top.selector} exceeds clientWidth)`
                : `Horizontal overflow +${layout.horizontalOverflowPx}px (page-level scrollWidth)`,
            layout.overflowUsedFallback
              ? zh
                ? `scrollWidth 超出 clientWidth ${layout.horizontalOverflowPx}px，但未能唯一定位单个可见子 DOM 节点。`
                : `scrollWidth exceeds clientWidth by ${layout.horizontalOverflowPx}px (no single visible child element isolated).`
              : zh
                ? `越界元素 Top ${layout.overflowCulprits.length}: ${selectorList} (+${layout.horizontalOverflowPx}px)`
                : `Overflowing culprits: ${selectorList} (+${layout.horizontalOverflowPx}px)`,
            top
              ? {
                  selector: top.selector,
                  inFirstFold: top.inFirstFold,
                  boundingBox: top.boundingBox,
                }
              : undefined,
          ),
        );
      }

      // CTA occlusion (P1, 1 per (viewport, selector))
      for (const occ of layout.occludedCtas) {
        drafts.push(
          makeDraft(
            'P1',
            'cta_occluded',
            vp,
            1,
            zh
              ? `${occ.occluderSelector} 遮挡 "${occ.label}" 按钮 (${occ.occlusionRatio})`
              : `${occ.occluderSelector} occludes "${occ.label}" CTA (${occ.occlusionRatio})`,
            zh
              ? `按钮 ${occ.selector} ("${occ.label}") 5 点采样命中遮挡 ${occ.occlusionRatio}，遮挡层为 ${occ.occluderSelector}。`
              : `CTA ${occ.selector} ("${occ.label}") occluded at ${occ.occlusionRatio} sample points by ${occ.occluderSelector}.`,
            {
              selector: occ.selector,
              occlusionRatio: occ.occlusionRatio,
              inFirstFold: occ.inFirstFold,
              boundingBox: occ.boundingBox,
            },
          ),
        );
      }

      // Broken images (P1, aggregated 1 per viewport)
      if (layout.brokenImages.length > 0) {
        const firstImg = layout.brokenImages[0]!;
        drafts.push(
          makeDraft(
            'P1',
            'broken_image',
            vp,
            layout.brokenImages.length,
            zh
              ? `发现图片裂图 ${layout.brokenImages.length} 处 (${firstImg.selector})`
              : `Broken images detected (${layout.brokenImages.length}x, e.g. ${firstImg.selector})`,
            layout.brokenImages.map((img) => `${img.selector} -> ${img.redactedSrc}`).join('\n'),
            {
              selector: firstImg.selector,
              redactedUrl: firstImg.redactedSrc,
              inFirstFold: firstImg.inFirstFold,
              boundingBox: firstImg.boundingBox,
            },
          ),
        );
      }
    }

    // Network failures: P1 same-origin .js/.css, P2 other non-RPC resources
    if (runtime.coreAssetFailures.length > 0) {
      const first = runtime.coreAssetFailures[0]!;
      drafts.push(
        makeDraft(
          'P1',
          'network_failure',
          vp,
          runtime.coreAssetFailures.length,
          zh
            ? `同源核心静态资源请求失败 ${runtime.coreAssetFailures.length} 项`
            : `Core same-origin JS/CSS asset failure (${runtime.coreAssetFailures.length}x)`,
          runtime.coreAssetFailures
            .map((f) => `${f.redactedUrl} (${f.statusOrReason})`)
            .join('\n'),
          { redactedUrl: first.redactedUrl },
        ),
      );
    }

    if (runtime.otherResourceFailures.length > 0) {
      const first = runtime.otherResourceFailures[0]!;
      drafts.push(
        makeDraft(
          'P2',
          'network_failure',
          vp,
          runtime.otherResourceFailures.length,
          zh
            ? `其他非 RPC 资源请求失败 ${runtime.otherResourceFailures.length} 项`
            : `Non-RPC subresource request failed (${runtime.otherResourceFailures.length}x)`,
          runtime.otherResourceFailures
            .map((f) => `${f.redactedUrl} (${f.statusOrReason})`)
            .join('\n'),
          { redactedUrl: first.redactedUrl },
        ),
      );
    }
  }

  // 2. Global Dead Links (P1) & Unverified External Links (P2)
  if (input.links.deadLinks.length > 0) {
    const firstDead = input.links.deadLinks[0]!;
    let samplePath = firstDead.redactedUrl;
    try {
      samplePath = new URL(firstDead.redactedUrl).pathname || firstDead.redactedUrl;
    } catch {
      // keep full
    }
    drafts.push(
      makeDraft(
        'P1',
        'dead_link',
        'global',
        input.links.deadLinks.length,
        zh
          ? `确认死链 ${input.links.deadLinks.length} 条 (${samplePath} → ${firstDead.status}${input.links.deadLinks.length > 1 ? ' 等' : ''})`
          : `Confirmed dead links: ${input.links.deadLinks.length} (${samplePath} → ${firstDead.status})`,
        input.links.deadLinks
          .map((l) => `${l.redactedUrl} → ${l.status} ("${l.text}")`)
          .join('\n'),
        {
          redactedUrl: firstDead.redactedUrl,
          httpStatus: typeof firstDead.status === 'number' ? firstDead.status : undefined,
        },
      ),
    );
  }

  if (input.links.unverifiedLinks.length > 0) {
    const firstUnv = input.links.unverifiedLinks[0]!;
    drafts.push(
      makeDraft(
        'P2',
        'unverified_link',
        'global',
        input.links.unverifiedLinks.length,
        zh
          ? `跨源外链反爬或超时未验证 ${input.links.unverifiedLinks.length} 条 (${firstUnv.redactedUrl} → ${firstUnv.status})`
          : `Cross-origin unverified links: ${input.links.unverifiedLinks.length} (${firstUnv.redactedUrl} → ${firstUnv.status})`,
        input.links.unverifiedLinks
          .map((l) => `${l.redactedUrl} → ${l.status} ("${l.text}")`)
          .join('\n'),
        {
          redactedUrl: firstUnv.redactedUrl,
          httpStatus: typeof firstUnv.status === 'number' ? firstUnv.status : undefined,
        },
      ),
    );
  }

  // 3. Web3 RPC & Wallet Modal issues
  if (input.web3) {
    // 3a. Passive RPC groups
    for (const grp of input.web3.interceptedRpcGroups) {
      const epLabel = grp.endpointsRedacted.join(', ');
      if (grp.failedCalls > 0 && !grp.recoveredByFallback) {
        const isCore = CORE_PASSIVE_READONLY_METHODS.has(grp.method);
        const sev: Severity = isCore ? 'P0' : 'P1';
        drafts.push(
          makeDraft(
            sev,
            'web3_rpc_issue',
            'web3',
            grp.failedCalls,
            zh
              ? `页面被动 ${grp.method} 连续 ${grp.failedCalls} 次失败 (${grp.lastErrorSummary ?? 'error'}, 无成功 Fallback)`
              : `Passive RPC ${grp.method} failed ${grp.failedCalls}/${grp.totalCalls} (${grp.lastErrorSummary ?? 'error'}, no fallback)`,
            zh
              ? `页面向 ${epLabel} 发起的 ${grp.totalCalls} 次 ${grp.method} 全部失败 (${grp.lastErrorSummary ?? 'error'})，同周期无备用节点恢复。`
              : `All ${grp.totalCalls} passive ${grp.method} calls to ${epLabel} failed (${grp.lastErrorSummary ?? 'error'}) without fallback recovery.`,
            {
              redactedUrl: grp.endpointsRedacted[0],
              latencyMs: grp.maxLatencyMs,
            },
          ),
        );
      } else if (grp.recoveredByFallback) {
        drafts.push(
          makeDraft(
            'P2',
            'web3_rpc_issue',
            'web3',
            grp.failedCalls,
            zh
              ? `页面被动 ${grp.method} 曾失败 ${grp.failedCalls} 次，已由 Fallback 恢复`
              : `Passive RPC ${grp.method} failed ${grp.failedCalls}x before recovering via fallback`,
            `Endpoints: ${epLabel} (${grp.lastErrorSummary ?? 'primary error'})`,
            {
              redactedUrl: grp.endpointsRedacted[0],
              latencyMs: grp.maxLatencyMs,
            },
          ),
        );
      } else if (grp.maxLatencyMs > input.rpcLatencyWarnMs) {
        drafts.push(
          makeDraft(
            'P2',
            'web3_rpc_issue',
            'web3',
            grp.totalCalls,
            zh
              ? `页面被动 ${grp.method} 响应偏慢 (${grp.maxLatencyMs}ms > ${input.rpcLatencyWarnMs}ms)`
              : `Passive RPC ${grp.method} high latency (${grp.maxLatencyMs}ms > ${input.rpcLatencyWarnMs}ms)`,
            `Endpoints: ${epLabel}`,
            {
              redactedUrl: grp.endpointsRedacted[0],
              latencyMs: grp.maxLatencyMs,
            },
          ),
        );
      }
    }

    // 3b. WebSocket connection errors (P2)
    if (input.web3.wsErrorCount > 0) {
      drafts.push(
        makeDraft(
          'P2',
          'web3_rpc_issue',
          'web3',
          input.web3.wsErrorCount,
          zh
            ? `WebSocket 连接级报错 (${input.web3.wsErrorCount} 次)`
            : `WebSocket connection-level errors (${input.web3.wsErrorCount}x)`,
          zh
            ? '页面运行期捕获到 WebSocket socketerror 事件。'
            : 'WebSocket connection emitted socketerror during page lifecycle.',
        ),
      );
    }

    // 3c. Active RPC endpoint probes
    for (const act of input.web3.activeRpcs) {
      if (act.chainIdMatched === false) {
        drafts.push(
          makeDraft(
            'P0',
            'web3_rpc_issue',
            'web3',
            1,
            zh
              ? `主动探活节点 ${act.name} chainId 错配 (期望 ${act.expectedChainId}, 实际 ${act.chainId})`
              : `Active RPC "${act.name}" chainId mismatch (expected ${act.expectedChainId}, got ${act.chainId})`,
            `${act.redactedUrl}: ${act.error ?? 'chainId mismatch'}`,
            {
              redactedUrl: act.redactedUrl,
              httpStatus: act.httpStatus,
              latencyMs: act.latencyMs,
            },
          ),
        );
      } else if (act.rateLimited) {
        // Orthogonal P2 per Section 4.3.5 & 4.4
        drafts.push(
          makeDraft(
            'P2',
            'web3_rpc_issue',
            'web3',
            1,
            zh
              ? `主动探活节点返回 ${act.httpStatus ?? act.rpcErrorCode ?? 429} (仅反映当前巡检机 IP 限流视角)`
              : `Active RPC probe (${act.name}) hit rate-limit ${act.httpStatus ?? act.rpcErrorCode ?? 429} (inspector IP perspective)`,
            `${act.redactedUrl}: ${act.error ?? 'Rate limited'}`,
            {
              redactedUrl: act.redactedUrl,
              httpStatus: act.httpStatus,
              latencyMs: act.latencyMs,
            },
          ),
        );
      } else if (!act.ok) {
        drafts.push(
          makeDraft(
            'P1',
            'web3_rpc_issue',
            'web3',
            1,
            zh
              ? `主动探活节点 ${act.name} 不可用 (${act.timedOut ? '7.5s 超时' : act.httpStatus ? `HTTP ${act.httpStatus}` : 'RPC 错误'})`
              : `Active RPC probe "${act.name}" failed (${act.timedOut ? 'timed out' : act.httpStatus ? `HTTP ${act.httpStatus}` : 'RPC error'})`,
            `${act.redactedUrl}: ${act.error ?? 'Probe failed'}`,
            {
              redactedUrl: act.redactedUrl,
              httpStatus: act.httpStatus,
              latencyMs: act.latencyMs,
            },
          ),
        );
      } else if (act.latencyMs > input.rpcLatencyWarnMs) {
        drafts.push(
          makeDraft(
            'P2',
            'web3_rpc_issue',
            'web3',
            1,
            zh
              ? `主动探活节点 ${act.name} 延迟偏高 (${act.latencyMs}ms)`
              : `Active RPC probe "${act.name}" high latency (${act.latencyMs}ms)`,
            `${act.redactedUrl}: ${act.latencyMs}ms > ${input.rpcLatencyWarnMs}ms`,
            {
              redactedUrl: act.redactedUrl,
              httpStatus: act.httpStatus,
              latencyMs: act.latencyMs,
            },
          ),
        );
      }
    }

    // 3d. Wallet modal issues
    if (input.explicitWalletTriggerMissingEverywhere) {
      drafts.push(
        makeDraft(
          'P0',
          'web3_wallet_modal_issue',
          'global',
          1,
          zh
            ? `所有正常视口均未找到显式配置的钱包按钮 (${input.explicitWalletTriggerSelector})`
            : `Configured wallet trigger (${input.explicitWalletTriggerSelector}) missing across all healthy viewports`,
          zh
            ? '显式 walletTriggerSelector 在全部 status=ok 视口均不可见或未挂载。'
            : 'Explicit walletTriggerSelector was not visible in any status=ok viewport.',
          { selector: input.explicitWalletTriggerSelector },
        ),
      );
    } else {
      for (const probe of Object.values(input.web3.walletProbes)) {
        if (probe.status === 'skipped') continue;
        if (!probe.modalDetected && probe.newPageErrors > 0) {
          drafts.push(
            makeDraft(
              'P0',
              'web3_wallet_modal_issue',
              probe.viewport,
              1,
              zh
                ? `视口 ${probe.viewport} 点击钱包按钮未唤起弹窗且触发未捕获崩溃`
                : `Wallet click on "${probe.viewport}" failed to open modal and threw PageError`,
              probe.notes,
              { selector: probe.triggerSelector },
            ),
          );
        } else if (!probe.modalDetected) {
          drafts.push(
            makeDraft(
              'P1',
              'web3_wallet_modal_issue',
              probe.viewport,
              1,
              zh
                ? `视口 ${probe.viewport} 点击钱包入口 1.5s 内未检测到弹窗`
                : `Wallet click on "${probe.viewport}" did not open a modal within 1.5s`,
              probe.notes,
              { selector: probe.triggerSelector },
            ),
          );
        } else if (probe.newPageErrors > 0) {
          drafts.push(
            makeDraft(
              'P1',
              'web3_wallet_modal_issue',
              probe.viewport,
              1,
              zh
                ? `视口 ${probe.viewport} 钱包弹窗唤起时伴随未捕获 PageError`
                : `Wallet modal on "${probe.viewport}" opened with ${probe.newPageErrors} uncaught PageError(s)`,
              probe.notes,
              { selector: probe.triggerSelector },
            ),
          );
        } else if (probe.newConsoleErrors > 0) {
          drafts.push(
            makeDraft(
              'P2',
              'web3_wallet_modal_issue',
              probe.viewport,
              1,
              zh
                ? `视口 ${probe.viewport} 钱包弹窗唤起时伴随 console.error`
                : `Wallet modal on "${probe.viewport}" opened with ${probe.newConsoleErrors} console.error(s)`,
              probe.notes,
              { selector: probe.triggerSelector },
            ),
          );
        }
      }
    }
  }

  return drafts;
}

export function scoreDraftIssues(
  drafts: DraftIssue[],
  viewports: ViewportSnapshot[],
): ScoredInspectionOutcome {
  const indexed = drafts.map((d, idx) => ({ d, idx }));
  indexed.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.d.severity] - SEVERITY_ORDER[b.d.severity];
    if (sevDiff !== 0) return sevDiff;
    const catDiff = CATEGORY_ORDER[a.d.category] - CATEGORY_ORDER[b.d.category];
    if (catDiff !== 0) return catDiff;
    return a.idx - b.idx;
  });

  const counts = { P0: 0, P1: 0, P2: 0 };
  const byCategory: Partial<Record<IssueCategory, CategoryDeduction>> = {};

  const issues: Issue[] = indexed.map(({ d }, i) => {
    const rawPts = SEVERITY_WEIGHT[d.severity];
    counts[d.severity]++;

    const existing = byCategory[d.category];
    const cap = CATEGORY_CAP[d.category];
    const nextRaw = (existing?.raw ?? 0) + rawPts;
    byCategory[d.category] = {
      raw: nextRaw,
      capped: Math.min(nextRaw, cap),
      cap,
    };

    return {
      ...d,
      id: `ISS-${String(i + 1).padStart(2, '0')}`,
      rawPointsDeducted: rawPts,
    };
  });

  let rawTotal = 0;
  let cappedTotal = 0;
  for (const catSummary of Object.values(byCategory)) {
    if (!catSummary) continue;
    rawTotal += catSummary.raw;
    cappedTotal += catSummary.capped;
  }

  const allBlocked =
    viewports.length > 0 && viewports.every((vp) => vp.status === 'blocked');
  const anyBlocked = viewports.some((vp) => vp.status === 'blocked');
  const anyNonBlocked = viewports.some((vp) => vp.status !== 'blocked');

  const score = allBlocked ? null : Math.max(0, 100 - cappedTotal);
  const partialBlock = anyBlocked && anyNonBlocked;

  let verdict: ReleaseVerdict;
  if (counts.P0 > 0) {
    verdict = 'BLOCK';
  } else if (anyBlocked) {
    verdict = 'INCONCLUSIVE';
  } else if (counts.P1 > 0) {
    verdict = 'WARN';
  } else {
    verdict = 'PASS';
  }

  return {
    issues,
    counts,
    score,
    verdict,
    partialBlock,
    deductionSummary: {
      rawTotal,
      cappedTotal,
      byCategory,
    },
  };
}

export function evaluateAndScoreInspection(
  input: BuildAndScoreInput,
): ScoredInspectionOutcome {
  const drafts = buildIssuesFromRawOutcomes(input);
  const snapshots = input.viewportOutcomes.map((o) => o.snapshot);
  return scoreDraftIssues(drafts, snapshots);
}
