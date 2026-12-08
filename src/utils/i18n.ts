import type { IssueCategory, Language, ReleaseVerdict, Severity } from '../types.js';

export interface I18nMessages {
  appBanner: string;
  verdictLabels: Record<ReleaseVerdict, string>;
  passWithSuggestions: (n: number) => string;
  severityShort: Record<Severity, string>;
  categoryLabels: Record<IssueCategory, string>;
  html: {
    reportTitle: string;
    checkedAt: string;
    duration: string;
    healthScore: string;
    rawVsCapped: (raw: number, capped: number) => string;
    foldComparisonTitle: string;
    showAnnotated: string;
    showClean: string;
    viewportBlockedTitle: string;
    viewportErrorTitle: string;
    viewportTimeoutTitle: string;
    aiSectionTitle: string;
    aiVisionBadge: string;
    aiDegradedNotice: string;
    aiSkippedNotice: string;
    web3SectionTitle: string;
    passiveRpcTitle: string;
    activeRpcTitle: string;
    activeRpcIpNote: string;
    walletProbeTitle: string;
    linksSectionTitle: string;
    linksSkippedNoViewport: string;
    issuesSectionTitle: string;
    noIssues: string;
    cappedBadge: (cap: number) => string;
    occurrencesLabel: (count: number) => string;
  };
  terminal: {
    aiSummaryLabel: string;
    inconclusiveWarnTitle: string;
    inconclusiveWarnBody: string;
    visionPrivacyNotice: string;
  };
}

const EN_MESSAGES: I18nMessages = {
  appBanner: 'PreFlight v1.0.1 — Web3 DApp / SaaS Pre-Launch Inspector',
  verdictLabels: {
    BLOCK: '🚫 BLOCK',
    WARN: '⚠️ WARN',
    PASS: '✅ PASS',
    INCONCLUSIVE: '🛡️ INCONCLUSIVE',
  },
  passWithSuggestions: (n) => `✅ PASS (with ${n} suggestion${n === 1 ? '' : 's'})`,
  severityShort: {
    P0: 'P0 Critical',
    P1: 'P1 Major',
    P2: 'P2 Minor',
  },
  categoryLabels: {
    navigation_or_blank_failure: 'Navigation / Blank Screen',
    layout_overflow: 'Horizontal Layout Overflow',
    cta_occluded: 'CTA Button Occlusion',
    broken_image: 'Broken Image',
    console_or_page_error: 'Runtime / Console Error',
    network_failure: 'Resource Network Failure',
    dead_link: 'Confirmed Dead Link',
    unverified_link: 'Unverified External Link',
    web3_rpc_issue: 'Web3 JSON-RPC Health',
    web3_wallet_modal_issue: 'Web3 Wallet Entry / Modal',
  },
  html: {
    reportTitle: 'PreFlight Pre-Launch Inspection Report',
    checkedAt: 'Checked At',
    duration: 'Duration',
    healthScore: 'Health Score',
    rawVsCapped: (raw, capped) => `Raw -${raw} / Capped -${capped}`,
    foldComparisonTitle: 'Desktop vs Mobile First-Fold Comparison',
    showAnnotated: 'Show Red Annotations',
    showClean: 'Clean Original',
    viewportBlockedTitle: 'WAF / Anti-Bot Challenge Detected (Blocked)',
    viewportErrorTitle: 'Navigation / Renderer Error',
    viewportTimeoutTitle: 'Navigation Timed Out',
    aiSectionTitle: 'AI Root-Cause Diagnosis & Suggested Fixes',
    aiVisionBadge: 'Vision Included',
    aiDegradedNotice: 'AI diagnosis timed out (5.5s budget) or failed; deterministic report preserved.',
    aiSkippedNotice: 'AI diagnosis disabled or model not configured.',
    web3SectionTitle: 'Web3 Read-Only Health Panel',
    passiveRpcTitle: 'Passive In-Page JSON-RPC Calls',
    activeRpcTitle: 'Active RPC Endpoint Probes (Inspector IP Perspective)',
    activeRpcIpNote: 'Active probes reflect inspector machine IP limits (429/-32005 graded P2 orthogonally).',
    walletProbeTitle: 'Cross-Viewport Wallet Modal Trigger',
    linksSectionTitle: 'Link Integrity Scan',
    linksSkippedNoViewport: 'Link scan not executed (no healthy viewport available).',
    issuesSectionTitle: 'Grouped Findings (P0 → P1 → P2)',
    noIssues: 'No issues detected across inspected viewports.',
    cappedBadge: (cap) => `Category capped at -${cap}`,
    occurrencesLabel: (count) => `${count}x`,
  },
  terminal: {
    aiSummaryLabel: 'AI Summary',
    inconclusiveWarnTitle: '⚠ WAF / CHALLENGE DETECTED (INCONCLUSIVE)',
    inconclusiveWarnBody:
      'One or more viewports hit a WAF/Turnstile challenge page. Configure staging bypass headers (-H / auth.extraHTTPHeaders) or pass --strict in CI to fail with exit code 2.',
    visionPrivacyNotice:
      '⚠ Privacy Notice: --ai-vision sends compressed first-fold screenshots WITHOUT pixel blurring to your configured LLM. Do NOT use on confidential unreleased Staging pages.',
  },
};

const ZH_MESSAGES: I18nMessages = {
  appBanner: 'PreFlight v1.0.1 — Web3 DApp / SaaS 上线前自动化巡检器',
  verdictLabels: {
    BLOCK: '🚫 BLOCK',
    WARN: '⚠️ WARN',
    PASS: '✅ PASS',
    INCONCLUSIVE: '🛡️ INCONCLUSIVE',
  },
  passWithSuggestions: (n) => `✅ PASS (with ${n} suggestions / 含 ${n} 条优化建议)`,
  severityShort: {
    P0: 'P0 致命',
    P1: 'P1 破版',
    P2: 'P2 优化',
  },
  categoryLabels: {
    navigation_or_blank_failure: '导航崩溃 / 白屏超时',
    layout_overflow: '横向滚动溢出',
    cta_occluded: '关键按钮遮挡',
    broken_image: '首屏图片裂图',
    console_or_page_error: '运行时 / 控制台报错',
    network_failure: '静态资源请求失败',
    dead_link: '确认死链 (404/5xx)',
    unverified_link: '外链反爬未验证',
    web3_rpc_issue: 'Web3 节点 RPC 异常',
    web3_wallet_modal_issue: 'Web3 钱包入口 / 弹窗',
  },
  html: {
    reportTitle: 'PreFlight 上线前自动化体检报告',
    checkedAt: '巡检时间',
    duration: '总耗时',
    healthScore: '健康得分',
    rawVsCapped: (raw, capped) => `原始扣分 -${raw} / 封顶扣分 -${capped}`,
    foldComparisonTitle: 'Desktop vs Mobile 首屏并排破版对比',
    showAnnotated: '显示红框标注 (Show Red Annotations)',
    showClean: '查看干净原图 (Clean Original)',
    viewportBlockedTitle: '命中 WAF / 人机验证挑战页 (Blocked)',
    viewportErrorTitle: '站点导航或渲染崩溃 (Error)',
    viewportTimeoutTitle: '视口加载超时 (Timeout)',
    aiSectionTitle: 'AI 根因诊断与修复建议',
    aiVisionBadge: '含首屏视觉截图',
    aiDegradedNotice: 'AI 诊断超出 5.5s 独立预算或调用异常，已自动降级并保留完整确定性报告。',
    aiSkippedNotice: '未启用 AI 诊断或未配置模型。',
    web3SectionTitle: 'Web3 只读专项探活面板',
    passiveRpcTitle: '页面被动 JSON-RPC 调用表现',
    activeRpcTitle: '主动 RPC 端点探活（巡检机 IP 视角）',
    activeRpcIpNote: '注：主动探活仅反映当前巡检机 IP 视角，命中 429/-32005 限流与被动结果解耦固定判 P2。',
    walletProbeTitle: '跨视口钱包入口点击探活',
    linksSectionTitle: '死链与外链扫描',
    linksSkippedNoViewport: '死链扫描未执行（无可用正常视口）。',
    issuesSectionTitle: '分级异常清单（P0 → P1 → P2）',
    noIssues: '未发现破版、死链或 Web3 异常。',
    cappedBadge: (cap) => `单类扣分封顶 -${cap}`,
    occurrencesLabel: (count) => `${count} 次`,
  },
  terminal: {
    aiSummaryLabel: 'AI 摘要',
    inconclusiveWarnTitle: '⚠ 检测到 WAF / 人机验证拦截 (INCONCLUSIVE)',
    inconclusiveWarnBody:
      '至少一个视口命中挑战页（未绕过）。Staging 环境请通过 -H 或 auth.extraHTTPHeaders 配置同源白名单令牌；CI 门禁请开启 --strict 返回退出码 2。',
    visionPrivacyNotice:
      '⚠ 隐私提示：--ai-vision 会将压缩首屏原图（不做像素级文字/域名打码）发送至所配置的 LLM 接口，机密未公开 Staging 页面请勿开启。',
  },
};

export function getMessages(lang: Language): I18nMessages {
  return lang === 'zh' ? ZH_MESSAGES : EN_MESSAGES;
}

export function formatVerdictDisplay(
  verdict: ReleaseVerdict,
  p2Count: number,
  lang: Language,
): string {
  const msg = getMessages(lang);
  if (verdict === 'PASS' && p2Count > 0) {
    return msg.passWithSuggestions(p2Count);
  }
  return msg.verdictLabels[verdict];
}
