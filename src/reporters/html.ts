import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TargetInspectionArtifacts } from '../core/runner.js';
import type { InspectionReport, ReleaseVerdict, Severity, TargetReport } from '../types.js';
import { formatVerdictDisplay, getMessages } from '../utils/i18n.js';

const MAX_HTML_BYTES_BUDGET = 600 * 1024; // < 600KB hard ceiling

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function verdictToneClass(verdict: ReleaseVerdict): string {
  switch (verdict) {
    case 'BLOCK':
      return 'tone-block';
    case 'WARN':
      return 'tone-warn';
    case 'INCONCLUSIVE':
      return 'tone-inconclusive';
    case 'PASS':
      return 'tone-pass';
  }
}

function severityToneClass(severity: Severity): string {
  switch (severity) {
    case 'P0':
      return 'sev-p0';
    case 'P1':
      return 'sev-p1';
    case 'P2':
      return 'sev-p2';
  }
}

function toDataUri(buf?: Buffer): string | undefined {
  if (!buf || buf.byteLength === 0) return undefined;
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

export interface RenderHtmlOptions {
  artifactsByTargetId?: Record<string, TargetInspectionArtifacts>;
  outputDir?: string;
  includeImages?: boolean;
}

async function resolveViewportDataUris(
  target: TargetReport,
  vpName: string,
  artifacts?: TargetInspectionArtifacts,
  outputDir?: string,
  includeImages = true,
): Promise<{ cleanUri?: string; annotatedUri?: string; walletUri?: string }> {
  if (!includeImages) return {};

  const mem = artifacts?.screenshotsByViewport[vpName];
  let cleanBuf = mem?.cleanJpeg;
  let annotatedBuf = mem?.annotatedJpeg;
  let walletBuf = mem?.walletModalJpeg;

  const snap = target.viewports[vpName];
  if (outputDir && snap) {
    if (!cleanBuf && snap.screenshotCleanFile) {
      cleanBuf = await readFile(join(outputDir, snap.screenshotCleanFile)).catch(() => undefined);
    }
    if (!annotatedBuf && snap.screenshotAnnotatedFile) {
      annotatedBuf = await readFile(join(outputDir, snap.screenshotAnnotatedFile)).catch(
        () => undefined,
      );
    }
    if (!walletBuf && snap.walletModalScreenshotFile) {
      walletBuf = await readFile(join(outputDir, snap.walletModalScreenshotFile)).catch(
        () => undefined,
      );
    }
  }

  const cleanUri = toDataUri(cleanBuf);
  // Deduplicate annotated URI reference if identical byte buffer to save ~50% HTML size on clean viewports
  const sameBuffer =
    cleanBuf && annotatedBuf && Buffer.compare(cleanBuf, annotatedBuf) === 0;
  const annotatedUri = sameBuffer ? cleanUri : (toDataUri(annotatedBuf) ?? cleanUri);
  const walletUri = toDataUri(walletBuf);

  return { cleanUri, annotatedUri, walletUri };
}

async function renderTargetSection(
  target: TargetReport,
  artifacts?: TargetInspectionArtifacts,
  outputDir?: string,
  includeImages = true,
): Promise<string> {
  const msg = getMessages(target.lang);
  const zh = target.lang === 'zh';
  const verdictBadgeText = formatVerdictDisplay(target.verdict, target.counts.P2, target.lang);
  const scoreDisplay = target.score === null ? 'N/A' : String(target.score);

  const viewportCards: string[] = [];
  const walletThumbs: string[] = [];

  for (const vp of Object.values(target.viewports)) {
    const uris = await resolveViewportDataUris(
      target,
      vp.viewport,
      artifacts,
      outputDir,
      includeImages,
    );

    if (uris.walletUri) {
      walletThumbs.push(
        `<div class="wallet-thumb"><div class="wallet-thumb-cap">${escapeHtml(vp.viewport)} modal</div><img src="${uris.walletUri}" alt="${escapeHtml(vp.viewport)} wallet modal" /></div>`,
      );
    }

    let mediaHtml: string;
    if (vp.status !== 'ok') {
      const statusTitle =
        vp.status === 'blocked'
          ? msg.html.viewportBlockedTitle
          : vp.status === 'timeout'
            ? msg.html.viewportTimeoutTitle
            : msg.html.viewportErrorTitle;
      mediaHtml = `<div class="vp-placeholder vp-status-${escapeHtml(vp.status)}">
        <div class="vp-placeholder-icon">${vp.status === 'blocked' ? '🛡️' : '⚠️'}</div>
        <div class="vp-placeholder-title">${escapeHtml(statusTitle)}</div>
        <div class="vp-placeholder-reason">${escapeHtml(vp.statusReason ?? vp.status)}</div>
      </div>`;
    } else if (uris.annotatedUri || uris.cleanUri) {
      const primarySrc = uris.annotatedUri ?? uris.cleanUri!;
      const cleanSrc = uris.cleanUri ?? primarySrc;
      const differs = primarySrc !== cleanSrc;
      mediaHtml = `<div class="vp-frame ${vp.width <= 500 ? 'vp-frame-mobile' : 'vp-frame-desktop'}">
        <img
          class="vp-screenshot"
          src="${primarySrc}"
          data-annotated="${differs ? primarySrc : ''}"
          data-clean="${cleanSrc}"
          alt="${escapeHtml(vp.viewport)} first-fold screenshot"
        />
      </div>`;
    } else {
      mediaHtml = `<div class="vp-placeholder"><div class="vp-placeholder-reason">Screenshot omitted to stay within &lt;600KB single-file budget</div></div>`;
    }

    const overflowTag =
      vp.horizontalOverflowPx > 0
        ? `<span class="chip chip-bad">+${vp.horizontalOverflowPx}px overflow</span>`
        : `<span class="chip chip-ok">0px overflow</span>`;

    viewportCards.push(`<div class="vp-card">
      <div class="vp-card-head">
        <div>
          <strong class="vp-name">${escapeHtml(vp.viewport.toUpperCase())}</strong>
          <span class="vp-dim">${vp.width}×${vp.height} · ${(vp.loadTimeMs / 1000).toFixed(2)}s</span>
        </div>
        <div class="vp-badges">
          <span class="chip ${vp.status === 'ok' ? 'chip-ok' : 'chip-bad'}">${escapeHtml(vp.status.toUpperCase())}</span>
          ${vp.status === 'ok' ? overflowTag : ''}
        </div>
      </div>
      ${mediaHtml}
    </div>`);
  }

  // AI Card
  const aiOpenAttr = target.aiDiagnosis.status === 'ok' ? 'open' : '';
  let aiInnerHtml: string;
  if (target.aiDiagnosis.status === 'ok' && target.aiDiagnosis.executiveSummary) {
    const fixCards = target.aiDiagnosis.topFixes
      .map(
        (f) => `<div class="fix-card">
          <div class="fix-head">
            ${f.relatedIssueIds.map((id) => `<span class="iss-pill">${escapeHtml(id)}</span>`).join('')}
            <strong>${escapeHtml(f.rootCause)}</strong>
          </div>
          <div class="fix-code">${escapeHtml(f.suggestedFix)}</div>
        </div>`,
      )
      .join('');
    aiInnerHtml = `<p class="ai-exec">${escapeHtml(target.aiDiagnosis.executiveSummary)}</p><div class="fix-grid">${fixCards}</div>`;
  } else if (target.aiDiagnosis.status === 'degraded_timeout_or_error') {
    aiInnerHtml = `<p class="muted">${escapeHtml(msg.html.aiDegradedNotice)}</p>`;
  } else {
    aiInnerHtml = `<p class="muted">${escapeHtml(msg.html.aiSkippedNotice)}</p>`;
  }

  const aiSectionHtml = `<details class="panel" ${aiOpenAttr}>
    <summary class="panel-summary">
      <span>🤖 ${escapeHtml(msg.html.aiSectionTitle)}</span>
      <span class="summary-meta">
        ${target.aiDiagnosis.visionIncluded ? `<span class="chip chip-warn">${escapeHtml(msg.html.aiVisionBadge)}</span>` : ''}
        ${target.aiDiagnosis.model ? `<span class="muted">${escapeHtml(target.aiDiagnosis.model)}</span>` : ''}
      </span>
    </summary>
    <div class="panel-body">${aiInnerHtml}</div>
  </details>`;

  // Web3 Panel
  let web3SectionHtml = '';
  if (target.web3) {
    const passiveRows =
      target.web3.interceptedRpcGroups.length === 0
        ? `<div class="muted">${zh ? '加载期未捕获页面 HTTP JSON-RPC 请求' : 'No passive HTTP JSON-RPC calls observed during load'}</div>`
        : target.web3.interceptedRpcGroups
            .map((g) => {
              const bad = g.failedCalls > 0 && !g.recoveredByFallback;
              return `<div class="kv-row">
                <span><code>${escapeHtml(g.method)}</code> <span class="muted">(${escapeHtml(g.endpointsRedacted.join(', '))})</span></span>
                <span class="chip ${bad ? 'chip-bad' : g.recoveredByFallback ? 'chip-warn' : 'chip-ok'}">
                  ${
                    bad
                      ? `${g.failedCalls}/${g.totalCalls} failed (no fallback)`
                      : g.recoveredByFallback
                        ? `${g.failedCalls} failed → Fallback OK`
                        : `${g.totalCalls}/${g.totalCalls} OK (${g.maxLatencyMs}ms)`
                  }
                </span>
              </div>`;
            })
            .join('');

    const activeRows =
      target.web3.activeRpcs.length === 0
        ? `<div class="muted">${zh ? '未配置主动探活 RPC 端点' : 'No active --rpc endpoints configured'}</div>`
        : target.web3.activeRpcs
            .map(
              (r) => `<div class="kv-row">
                <span><strong>${escapeHtml(r.name)}</strong> <code class="muted">${escapeHtml(r.redactedUrl)}</code></span>
                <span class="chip ${r.ok ? 'chip-ok' : r.rateLimited ? 'chip-warn' : 'chip-bad'}">
                  ${
                    r.ok
                      ? `OK · chainId ${escapeHtml(r.chainId ?? '')} · ${r.latencyMs}ms`
                      : r.rateLimited
                        ? `429 Rate-Limited (P2 IP view)`
                        : escapeHtml(r.error ?? 'Failed')
                  }
                </span>
              </div>`,
            )
            .join('');

    const walletRows = Object.values(target.web3.walletProbes)
      .map(
        (w) => `<div class="kv-row">
          <span><strong>${escapeHtml(w.viewport)}</strong> <span class="muted">${escapeHtml(w.notes)}</span></span>
          <span class="chip ${w.status === 'passed' ? 'chip-ok' : w.status === 'skipped' ? 'chip-neutral' : 'chip-bad'}">${escapeHtml(w.status.toUpperCase())}</span>
        </div>`,
      )
      .join('');

    web3SectionHtml = `<section class="panel">
      <div class="panel-header">⛓️ ${escapeHtml(msg.html.web3SectionTitle)}</div>
      <div class="panel-body web3-grid">
        <div class="subcard">
          <h4>${escapeHtml(msg.html.passiveRpcTitle)}</h4>
          ${passiveRows}
        </div>
        <div class="subcard">
          <h4>${escapeHtml(msg.html.activeRpcTitle)}</h4>
          <p class="tiny-note">${escapeHtml(msg.html.activeRpcIpNote)}</p>
          ${activeRows}
        </div>
        <div class="subcard">
          <h4>${escapeHtml(msg.html.walletProbeTitle)}</h4>
          ${walletRows}
          ${walletThumbs.length > 0 ? `<div class="wallet-thumbs">${walletThumbs.join('')}</div>` : ''}
        </div>
      </div>
    </section>`;
  }

  // Grouped Issues
  const issueItems =
    target.issues.length === 0
      ? `<div class="empty-ok">✅ ${escapeHtml(msg.html.noIssues)}</div>`
      : target.issues
          .map((iss) => {
            const catDed = target.deductionSummary.byCategory[iss.category];
            const isCapped = Boolean(catDed && catDed.raw > catDed.cap);
            return `<details class="issue-row">
              <summary class="issue-summary">
                <span class="iss-id">${escapeHtml(iss.id)}</span>
                <span class="sev-pill ${severityToneClass(iss.severity)}">${escapeHtml(msg.severityShort[iss.severity])}</span>
                <span class="chip chip-neutral">${escapeHtml(iss.viewport)}</span>
                <span class="chip chip-neutral">${escapeHtml(msg.html.occurrencesLabel(iss.occurrences))}</span>
                <span class="iss-title">${escapeHtml(iss.title)}</span>
                ${isCapped && catDed ? `<span class="chip chip-warn">${escapeHtml(msg.html.cappedBadge(catDed.cap))}</span>` : ''}
              </summary>
              <div class="issue-detail">
                <pre>${escapeHtml(iss.redactedDetail)}</pre>
              </div>
            </details>`;
          })
          .join('');

  return `<article class="target-block">
    <header class="verdict-bar">
      <div class="verdict-left">
        <div class="brand-kicker">⚡ PREFLIGHT v1.0.1</div>
        <h1 class="target-title">${escapeHtml(target.name)}</h1>
        <div class="target-meta">
          <code>${escapeHtml(target.redactedUrl)}</code>
          <span>· ${(target.durationMs / 1000).toFixed(2)}s</span>
          <span>· ${escapeHtml(target.checkedAt)}</span>
        </div>
      </div>
      <div class="verdict-right">
        <div class="counts-pills">
          <span class="sev-pill sev-p0">P0: ${target.counts.P0}</span>
          <span class="sev-pill sev-p1">P1: ${target.counts.P1}</span>
          <span class="sev-pill sev-p2">P2: ${target.counts.P2}</span>
        </div>
        <div class="score-box">
          <div class="score-num">${escapeHtml(scoreDisplay)}<span class="score-den">/100</span></div>
          <div class="score-sub">${escapeHtml(msg.html.rawVsCapped(target.deductionSummary.rawTotal, target.deductionSummary.cappedTotal))}</div>
        </div>
        <div class="verdict-badge ${verdictToneClass(target.verdict)}">
          ${escapeHtml(verdictBadgeText)}
          ${target.partialBlock ? '<div class="partial-note">Partial WAF Block</div>' : ''}
        </div>
      </div>
    </header>

    <section class="fold-section">
      <div class="fold-toolbar">
        <h2>${escapeHtml(msg.html.foldComparisonTitle)}</h2>
        <div class="toggle-group" role="group" aria-label="Annotation toggle">
          <button type="button" class="toggle-btn active" data-mode="annotated">${escapeHtml(msg.html.showAnnotated)}</button>
          <button type="button" class="toggle-btn" data-mode="clean">${escapeHtml(msg.html.showClean)}</button>
        </div>
      </div>
      <div class="vp-grid">
        ${viewportCards.join('\n')}
      </div>
    </section>

    ${aiSectionHtml}
    ${web3SectionHtml}

    <section class="panel">
      <div class="panel-header">🔎 ${escapeHtml(msg.html.issuesSectionTitle)}</div>
      <div class="panel-body">${issueItems}</div>
    </section>
  </article>`;
}

function wrapHtmlDocument(title: string, lang: string, bodySections: string): string {
  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #070b14;
      --panel: #0f172a;
      --panel-2: #162033;
      --border: #1e293b;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --red: #ef4444;
      --amber: #f59e0b;
      --green: #10b981;
      --blue: #38bdf8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 16px 22px 36px;
    }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .container { max-width: 1380px; margin: 0 auto; }
    .target-block { margin-bottom: 32px; }
    .verdict-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      background: linear-gradient(180deg, #111c33, #0f172a);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 14px 20px;
      margin-bottom: 14px;
    }
    .brand-kicker { font-size: 11px; font-weight: 800; letter-spacing: 0.08em; color: var(--blue); }
    .target-title { font-size: 20px; font-weight: 800; margin: 2px 0; }
    .target-meta { font-size: 12px; color: var(--muted); display: flex; gap: 8px; flex-wrap: wrap; }
    .verdict-right { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .counts-pills { display: flex; gap: 6px; }
    .score-box {
      text-align: right;
      padding: 6px 12px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .score-num { font-size: 24px; font-weight: 800; line-height: 1.1; }
    .score-den { font-size: 13px; color: var(--muted); font-weight: 600; margin-left: 2px; }
    .score-sub { font-size: 11px; color: var(--muted); }
    .verdict-badge {
      font-size: 15px;
      font-weight: 800;
      padding: 10px 16px;
      border-radius: 10px;
      letter-spacing: 0.02em;
    }
    .partial-note { font-size: 11px; font-weight: 600; opacity: 0.9; }
    .tone-block { background: rgba(239, 68, 68, 0.2); border: 2px solid var(--red); color: #fecaca; }
    .tone-warn { background: rgba(245, 158, 11, 0.2); border: 2px solid var(--amber); color: #fde68a; }
    .tone-pass { background: rgba(16, 185, 129, 0.2); border: 2px solid var(--green); color: #a7f3d0; }
    .tone-inconclusive { background: rgba(56, 189, 248, 0.18); border: 2px solid var(--blue); color: #bae6fd; }

    .fold-section {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 14px 18px;
      margin-bottom: 14px;
    }
    .fold-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .fold-toolbar h2 { font-size: 15px; font-weight: 700; }
    .toggle-group {
      display: inline-flex;
      background: #080d1a;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 3px;
      gap: 4px;
    }
    .toggle-btn {
      background: transparent;
      color: var(--muted);
      border: 0;
      padding: 6px 12px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    .toggle-btn.active { background: var(--red); color: #fff; }

    .vp-grid {
      display: grid;
      grid-template-columns: 1.55fr 1fr;
      gap: 16px;
      align-items: stretch;
    }
    @media (max-width: 960px) { .vp-grid { grid-template-columns: 1fr; } }
    .vp-card {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
    }
    .vp-card-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      gap: 8px;
      flex-wrap: wrap;
    }
    .vp-name { font-size: 13px; letter-spacing: 0.04em; }
    .vp-dim { font-size: 12px; color: var(--muted); margin-left: 6px; }
    .vp-badges { display: flex; gap: 6px; }
    .vp-frame {
      background: #050811;
      border-radius: 8px;
      border: 1px solid #1e293b;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      height: 455px;
    }
    .vp-screenshot {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      display: block;
    }
    .vp-placeholder {
      height: 455px;
      border: 1px dashed #334155;
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      text-align: center;
      background: rgba(15, 23, 42, 0.6);
    }
    .vp-placeholder-icon { font-size: 36px; margin-bottom: 10px; }
    .vp-placeholder-title { font-weight: 700; font-size: 15px; margin-bottom: 6px; }
    .vp-placeholder-reason { font-size: 12px; color: var(--muted); max-width: 420px; }

    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      margin-bottom: 14px;
      overflow: hidden;
    }
    .panel-header, .panel-summary {
      padding: 12px 18px;
      font-weight: 700;
      font-size: 14px;
      background: rgba(22, 32, 51, 0.65);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      cursor: pointer;
    }
    .panel-body { padding: 14px 18px; }
    .ai-exec {
      font-size: 14px;
      line-height: 1.6;
      padding: 10px 14px;
      background: rgba(56, 189, 248, 0.08);
      border-left: 3px solid var(--blue);
      border-radius: 6px;
      margin-bottom: 12px;
    }
    .fix-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; }
    .fix-card { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .fix-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; font-size: 13px; }
    .fix-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #bae6fd;
      background: #080d19;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid #1e293b;
    }

    .web3-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; }
    .subcard { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .subcard h4 { font-size: 13px; margin-bottom: 8px; color: #e2e8f0; }
    .tiny-note { font-size: 11px; color: var(--muted); margin-bottom: 8px; }
    .kv-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 6px 0;
      border-top: 1px solid rgba(148, 163, 184, 0.12);
      font-size: 12px;
    }
    .wallet-thumbs { display: flex; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
    .wallet-thumb img { max-height: 96px; border-radius: 6px; border: 1px solid var(--border); }
    .wallet-thumb-cap { font-size: 11px; color: var(--muted); margin-bottom: 2px; }

    .issue-row {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 8px;
    }
    .issue-summary {
      padding: 10px 14px;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      cursor: pointer;
      font-size: 13px;
    }
    .iss-id, .iss-pill {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      font-weight: 700;
      background: #090e1a;
      border: 1px solid #334155;
      padding: 2px 6px;
      border-radius: 5px;
    }
    .iss-title { font-weight: 600; flex: 1; min-width: 200px; }
    .issue-detail { padding: 10px 14px; border-top: 1px solid var(--border); background: #090e1a; }
    .issue-detail pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; color: #cbd5e1; }

    .sev-pill, .chip {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .sev-p0 { background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.5); }
    .sev-p1 { background: rgba(245, 158, 11, 0.22); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.5); }
    .sev-p2 { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.45); }
    .chip-ok { background: rgba(16, 185, 129, 0.18); color: #6ee7b7; }
    .chip-bad { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
    .chip-warn { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
    .chip-neutral { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; }
    .muted { color: var(--muted); }
    .empty-ok { padding: 12px; color: #6ee7b7; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    ${bodySections}
  </div>
  <script>
    document.querySelectorAll('.fold-section').forEach(function (sec) {
      const buttons = sec.querySelectorAll('.toggle-btn');
      const images = sec.querySelectorAll('.vp-screenshot');
      buttons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          const mode = btn.getAttribute('data-mode');
          buttons.forEach(function (b) { b.classList.toggle('active', b === btn); });
          images.forEach(function (img) {
            const ann = img.getAttribute('data-annotated');
            const clean = img.getAttribute('data-clean');
            if (mode === 'clean' && clean) {
              img.setAttribute('src', clean);
            } else if (ann) {
              img.setAttribute('src', ann);
            } else if (clean) {
              img.setAttribute('src', clean);
            }
          });
        });
      });
    });
  </script>
</body>
</html>`;
}

/**
 * Generates a 100% self-contained single-file offline HTML report guaranteed to stay < 600KB.
 */
export async function renderHtmlReport(
  report: InspectionReport,
  options: RenderHtmlOptions = {},
): Promise<string> {
  const primaryLang = report.targets[0]?.lang ?? 'en';
  const msg = getMessages(primaryLang);

  const buildPass = async (includeImages: boolean) => {
    const sections: string[] = [];
    for (const t of report.targets) {
      sections.push(
        await renderTargetSection(
          t,
          options.artifactsByTargetId?.[t.targetId],
          options.outputDir,
          includeImages,
        ),
      );
    }
    return wrapHtmlDocument(msg.html.reportTitle, primaryLang, sections.join('\n'));
  };

  const withImages = await buildPass(options.includeImages ?? true);
  if (Buffer.byteLength(withImages, 'utf8') < MAX_HTML_BYTES_BUDGET) {
    return withImages;
  }

  // Safety fallback for large multi-target batch runs: omit inline base64 images so single file stays < 600KB
  return buildPass(false);
}
