import pc from 'picocolors';
import type { Language, TargetReport } from '../types.js';
import { formatVerdictDisplay, getMessages } from '../utils/i18n.js';

function charVisualWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e80 ? 2 : 1;
}

function padCell(text: string, width: number): string {
  // Compute full visual width first so exact-fit cells (e.g. "ISS-01" in width 6) never truncate
  let totalVisLen = 0;
  for (const ch of text) {
    totalVisLen += charVisualWidth(ch);
  }
  if (totalVisLen <= width) {
    return text + ' '.repeat(width - totalVisLen);
  }

  let visLen = 0;
  let out = '';
  for (const ch of text) {
    const w = charVisualWidth(ch);
    if (visLen + w > width - 1) {
      out += '…';
      visLen += 1;
      break;
    }
    out += ch;
    visLen += w;
  }
  return out + ' '.repeat(Math.max(0, width - visLen));
}

export function renderTargetTerminalSummary(
  target: TargetReport,
  options: { aiModeLabel: string },
): string {
  const msg = getMessages(target.lang);
  const lines: string[] = [];

  lines.push('');
  lines.push(pc.bold(pc.cyan(`⚡ ${msg.appBanner}`)));
  lines.push(pc.dim('─'.repeat(74)));
  lines.push(`Target  : ${pc.bold(target.redactedUrl)}`);
  const vpModes = Object.values(target.viewports)
    .map((v) => `${v.viewport} (${v.width}×${v.height})`)
    .join(' ∥ ');
  lines.push(`Mode    : ${vpModes}${target.web3 ? ' ∥ Web3 Probe' : ''}`);
  lines.push(`AI Mode : ${options.aiModeLabel}`);
  lines.push('');

  // Stage bullets (✔ / ✖ / ⚠)
  for (const vp of Object.values(target.viewports)) {
    const secs = (vp.loadTimeMs / 1000).toFixed(1);
    const vpOccluded = target.issues.filter(
      (i) => i.viewport === vp.viewport && i.category === 'cta_occluded',
    ).length;
    const walletStatus = target.web3?.walletProbes[vp.viewport]?.status;

    if (vp.status === 'blocked') {
      lines.push(
        `${pc.yellow('⚠')} [${vp.viewport.padEnd(7)}] Hit WAF / Challenge page (${vp.statusReason ?? 'blocked'})`,
      );
    } else if (vp.status !== 'ok' || vp.isBlank) {
      lines.push(
        `${pc.red('✖')} [${vp.viewport.padEnd(7)}] Failed (${vp.status}): ${vp.statusReason ?? 'blank/error'}`,
      );
    } else if (vp.horizontalOverflowPx > 0 || vpOccluded > 0) {
      lines.push(
        `${pc.red('✖')} [${vp.viewport.padEnd(7)}] Loaded in ${secs}s → +${vp.horizontalOverflowPx}px horizontal overflow, ${vpOccluded} CTA occluded`,
      );
    } else {
      const walletSuffix =
        walletStatus === 'passed' ? ', wallet modal passed' : '';
      lines.push(
        `${pc.green('✔')} [${vp.viewport.padEnd(7)}] Loaded in ${secs}s (0 overflow, 0 occluded CTAs${walletSuffix})`,
      );
    }
  }

  // Runtime errors
  for (const iss of target.issues.filter((i) => i.category === 'console_or_page_error')) {
    const sym = iss.severity === 'P2' ? pc.yellow('⚠') : pc.red('✖');
    lines.push(`${sym} [runtime] ${iss.viewport}: ${iss.title}`);
  }

  // Links
  if (target.links.skippedReason === 'no_ok_viewport') {
    lines.push(`${pc.yellow('⚠')} [links]   ${msg.html.linksSkippedNoViewport}`);
  } else {
    if (target.links.deadLinks.length > 0) {
      lines.push(
        `${pc.red('✖')} [links]   Checked ${target.links.checkedCount} links (from ${target.links.sourceViewport}) → ${target.links.deadLinks.length} dead links`,
      );
    } else {
      lines.push(
        `${pc.green('✔')} [links]   Checked ${target.links.checkedCount} links (from ${target.links.sourceViewport}) → 0 dead links`,
      );
    }
    if (target.links.unverifiedLinks.length > 0) {
      const firstUnv = target.links.unverifiedLinks[0]!;
      lines.push(
        `${pc.yellow('⚠')} [links]   ${target.links.unverifiedLinks.length} cross-origin link(s) unverified (${firstUnv.redactedUrl} → ${firstUnv.status})`,
      );
    }
  }

  // Web3
  if (target.web3) {
    for (const g of target.web3.interceptedRpcGroups) {
      if (g.failedCalls > 0 && !g.recoveredByFallback) {
        lines.push(
          `${pc.red('✖')} [web3]    Passive RPC ${g.method} failed ${g.failedCalls}/${g.totalCalls} on ${g.endpointsRedacted.join(', ')} (no fallback)`,
        );
      } else if (g.recoveredByFallback) {
        lines.push(
          `${pc.yellow('⚠')} [web3]    Passive RPC ${g.method} failed ${g.failedCalls}x then recovered via fallback`,
        );
      }
    }
    for (const r of target.web3.activeRpcs) {
      if (r.ok) {
        lines.push(
          `${pc.green('✔')} [web3]    Active RPC ${r.name} (${r.redactedUrl}) OK (${r.latencyMs}ms)`,
        );
      } else if (r.rateLimited) {
        lines.push(
          `${pc.yellow('⚠')} [web3]    Active RPC probe (${r.redactedUrl}) hit ${r.httpStatus ?? 429} from local IP`,
        );
      } else {
        lines.push(
          `${pc.red('✖')} [web3]    Active RPC probe (${r.redactedUrl}) failed: ${r.error ?? 'error'}`,
        );
      }
    }

    const walletSummary = Object.values(target.web3.walletProbes)
      .map((w) => `${w.viewport} ${w.status}`)
      .join(', ');
    if (walletSummary) {
      const anyFailed = Object.values(target.web3.walletProbes).some((w) => w.status === 'failed');
      lines.push(
        `${anyFailed ? pc.red('✖') : pc.green('✔')} [web3]    Wallet trigger: ${walletSummary}`,
      );
    }
  }

  if (target.aiDiagnosis.status === 'ok') {
    lines.push(`${pc.green('✔')} [ai]      Executive summary generated`);
  } else if (target.aiDiagnosis.status === 'degraded_timeout_or_error') {
    lines.push(`${pc.yellow('⚠')} [ai]      ${msg.html.aiDegradedNotice}`);
  }

  // Findings Box Table
  if (target.issues.length > 0) {
    lines.push('');
    lines.push('┌────────┬────────────┬──────────┬────────────────────────────────────────────────────┐');
    lines.push('│ ID     │ Severity   │ Scope    │ Finding                                            │');
    lines.push('├────────┼────────────┼──────────┼────────────────────────────────────────────────────┤');
    for (const iss of target.issues) {
      const idCol = padCell(iss.id, 6);
      const sevCol = padCell(msg.severityShort[iss.severity], 10);
      const scopeCol = padCell(iss.viewport, 8);
      const findCol = padCell(iss.title, 50);
      lines.push(`│ ${idCol} │ ${sevCol} │ ${scopeCol} │ ${findCol} │`);
    }
    lines.push('└────────┴────────────┴──────────┴────────────────────────────────────────────────────┘');
  }

  lines.push('');
  const cappedCats = Object.entries(target.deductionSummary.byCategory)
    .filter(([, v]) => v && v.raw > v.cap)
    .map(([k, v]) => `${k} capped at -${v!.cap}`);
  const capSuffix = cappedCats.length > 0 ? ` [${cappedCats.join(', ')}]` : '';

  lines.push(
    `Counts  : ${target.counts.P0} P0, ${target.counts.P1} P1, ${target.counts.P2} P2  (Raw deduction: -${target.deductionSummary.rawTotal}, Capped deduction: -${target.deductionSummary.cappedTotal}${capSuffix})`,
  );

  const verdictStr = formatVerdictDisplay(target.verdict, target.counts.P2, target.lang);
  const coloredVerdict =
    target.verdict === 'BLOCK'
      ? pc.bold(pc.red(verdictStr))
      : target.verdict === 'WARN' || target.verdict === 'INCONCLUSIVE'
        ? pc.bold(pc.yellow(verdictStr))
        : pc.bold(pc.green(verdictStr));

  const scoreStr = target.score === null ? 'N/A' : `${target.score} / 100`;
  lines.push(`Score   : ${pc.bold(scoreStr)}  │  Verdict: ${coloredVerdict}`);

  if (target.aiDiagnosis.status === 'ok' && target.aiDiagnosis.executiveSummary) {
    lines.push(`${msg.terminal.aiSummaryLabel} : ${target.aiDiagnosis.executiveSummary}`);
  }

  return lines.join('\n');
}

export function renderInconclusiveWarningBox(lang: Language): string {
  const msg = getMessages(lang);
  const border = '═'.repeat(72);
  return [
    '',
    pc.yellow(`╔${border}╗`),
    pc.yellow(`║ ${pc.bold(msg.terminal.inconclusiveWarnTitle)}`),
    pc.yellow(`║ ${msg.terminal.inconclusiveWarnBody}`),
    pc.yellow(`╚${border}╝`),
  ].join('\n');
}
