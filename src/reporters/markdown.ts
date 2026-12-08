import type { InspectionReport, TargetReport } from '../types.js';
import { formatVerdictDisplay, getMessages } from '../utils/i18n.js';

function renderSingleTargetMarkdown(target: TargetReport): string {
  const msg = getMessages(target.lang);
  const zh = target.lang === 'zh';
  const verdictText = formatVerdictDisplay(target.verdict, target.counts.P2, target.lang);
  const scoreText = target.score === null ? 'N/A (Blocked)' : `${target.score} / 100`;

  const lines: string[] = [];
  lines.push(`## ${target.name} (\`${target.redactedUrl}\`)`);
  lines.push('');
  lines.push(
    `| ${zh ? '裁决结论' : 'Verdict'} | ${msg.html.healthScore} | P0 / P1 / P2 | ${msg.html.duration} |`,
  );
  lines.push('| :--- | :--- | :--- | :--- |');
  lines.push(
    `| **${verdictText}**${target.partialBlock ? ' *(Partial WAF Block)*' : ''} | **${scoreText}** (${msg.html.rawVsCapped(target.deductionSummary.rawTotal, target.deductionSummary.cappedTotal)}) | \`${target.counts.P0} P0\`, \`${target.counts.P1} P1\`, \`${target.counts.P2} P2\` | ${(target.durationMs / 1000).toFixed(1)}s |`,
  );
  lines.push('');

  // Viewports summary
  lines.push(`### ${msg.html.foldComparisonTitle}`);
  for (const vp of Object.values(target.viewports)) {
    lines.push(
      `- **${vp.viewport}** (\`${vp.width}×${vp.height}\`): \`${vp.status}\` — ${(vp.loadTimeMs / 1000).toFixed(2)}s${
        vp.horizontalOverflowPx > 0 ? `, +${vp.horizontalOverflowPx}px overflow` : ''
      }${vp.statusReason ? ` (${vp.statusReason})` : ''}`,
    );
  }
  lines.push('');

  // AI Diagnosis
  if (target.aiDiagnosis.status === 'ok' && target.aiDiagnosis.executiveSummary) {
    lines.push(`### ${msg.html.aiSectionTitle}`);
    lines.push(`> ${target.aiDiagnosis.executiveSummary}`);
    lines.push('');
    for (const fix of target.aiDiagnosis.topFixes) {
      const ids = fix.relatedIssueIds.length > 0 ? `[${fix.relatedIssueIds.join(', ')}] ` : '';
      lines.push(`- **${ids}${fix.rootCause}**`);
      lines.push(`  - ${zh ? '修复建议' : 'Suggested Fix'}: ${fix.suggestedFix}`);
    }
    lines.push('');
  } else if (target.aiDiagnosis.status === 'degraded_timeout_or_error') {
    lines.push(`> ${msg.html.aiDegradedNotice}`);
    lines.push('');
  }

  // Web3 section
  if (target.web3) {
    lines.push(`### ${msg.html.web3SectionTitle}`);
    if (target.web3.interceptedRpcGroups.length > 0) {
      lines.push(`- **${msg.html.passiveRpcTitle}**:`);
      for (const g of target.web3.interceptedRpcGroups) {
        lines.push(
          `  - \`${g.method}\`: ${g.failedCalls}/${g.totalCalls} failed${
            g.recoveredByFallback ? ' (Recovered via Fallback)' : ''
          } — ${g.endpointsRedacted.join(', ')}`,
        );
      }
    }
    if (target.web3.activeRpcs.length > 0) {
      lines.push(`- **${msg.html.activeRpcTitle}** *(${msg.html.activeRpcIpNote})*:`);
      for (const r of target.web3.activeRpcs) {
        lines.push(
          `  - **${r.name}** (\`${r.redactedUrl}\`): ${
            r.ok
              ? `OK (chainId=${r.chainId}, block=${r.blockNumber}, ${r.latencyMs}ms)`
              : r.rateLimited
                ? `Rate-Limited (${r.httpStatus ?? r.rpcErrorCode ?? 429})`
                : `Failed (${r.error ?? 'error'})`
          }`,
        );
      }
    }
    const walletEntries = Object.values(target.web3.walletProbes);
    if (walletEntries.length > 0) {
      lines.push(`- **${msg.html.walletProbeTitle}**:`);
      for (const w of walletEntries) {
        lines.push(`  - \`${w.viewport}\`: **${w.status}** — ${w.notes}`);
      }
    }
    lines.push('');
  }

  // Links section
  lines.push(`### ${msg.html.linksSectionTitle}`);
  if (target.links.skippedReason === 'no_ok_viewport') {
    lines.push(`- ${msg.html.linksSkippedNoViewport}`);
  } else {
    lines.push(
      `- Checked **${target.links.checkedCount}** links (source: \`${target.links.sourceViewport}\`) — Dead: **${target.links.deadLinks.length}**, Unverified: **${target.links.unverifiedLinks.length}**`,
    );
  }
  lines.push('');

  // Grouped Findings
  lines.push(`### ${msg.html.issuesSectionTitle}`);
  if (target.issues.length === 0) {
    lines.push(`- ${msg.html.noIssues}`);
  } else {
    for (const iss of target.issues) {
      const catDed = target.deductionSummary.byCategory[iss.category];
      const cappedTag =
        catDed && catDed.raw > catDed.cap ? ` *(${msg.html.cappedBadge(catDed.cap)})*` : '';
      lines.push(
        `- **[${iss.id}] [${msg.severityShort[iss.severity]}] (${iss.viewport}, ${msg.html.occurrencesLabel(iss.occurrences)})** ${iss.title}${cappedTag}`,
      );
      lines.push(`  - \`${iss.redactedDetail.replace(/\n/g, ' | ')}\``);
    }
  }
  lines.push('');

  return lines.join('\n');
}

export function renderMarkdownReport(report: InspectionReport): string {
  const primaryLang = report.targets[0]?.lang ?? 'en';
  const msg = getMessages(primaryLang);
  const header = [
    `# ⚡ ${msg.html.reportTitle}`,
    '',
    `- **Version**: v${report.toolVersion}`,
    `- **Generated At**: ${report.generatedAt}`,
    '',
    '---',
    '',
  ].join('\n');

  const body = report.targets.map((t) => renderSingleTargetMarkdown(t)).join('\n---\n\n');
  return `${header}${body}`;
}
