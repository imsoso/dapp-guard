export type Severity = 'P0' | 'P1' | 'P2';
export type ReleaseVerdict = 'BLOCK' | 'WARN' | 'PASS' | 'INCONCLUSIVE';
export type ViewportStatus = 'ok' | 'timeout' | 'blocked' | 'error';
export type Language = 'en' | 'zh';
export type TargetType = 'web3-dapp' | 'saas';

export type IssueCategory =
  | 'navigation_or_blank_failure'
  | 'layout_overflow'
  | 'cta_occluded'
  | 'broken_image'
  | 'console_or_page_error'
  | 'network_failure'
  | 'dead_link'
  | 'unverified_link'
  | 'web3_rpc_issue'
  | 'web3_wallet_modal_issue';

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IssueEvidence {
  selector?: string;
  redactedUrl?: string;
  httpStatus?: number;
  latencyMs?: number;
  occlusionRatio?: string;
  inFirstFold?: boolean;
  boundingBox?: BoundingBox;
}

export interface Issue {
  id: string;
  severity: Severity;
  category: IssueCategory;
  viewport: string;
  occurrences: number;
  rawPointsDeducted: number; // 30 | 10 | 3
  title: string;
  redactedDetail: string;
  evidence?: IssueEvidence;
}

export interface ViewportSnapshot {
  viewport: string;
  width: number;
  height: number;
  status: ViewportStatus;
  statusReason?: string;
  loadTimeMs: number;
  isBlank: boolean;
  horizontalOverflowPx: number;
  skippedCtas: string[];
  screenshotCleanFile?: string;
  screenshotAnnotatedFile?: string;
  walletModalScreenshotFile?: string;
}

export interface WalletViewportProbe {
  viewport: string;
  status: 'passed' | 'failed' | 'skipped';
  triggerSelector?: string;
  modalDetected: boolean;
  modalSelector?: string;
  newPageErrors: number;
  newConsoleErrors: number;
  notes: string;
}

export interface ActiveRpcProbeItem {
  name: string;
  redactedUrl: string;
  attempts: number;
  ok: boolean;
  timedOut: boolean;
  httpStatus?: number;
  rpcErrorCode?: number;
  chainId?: string;
  expectedChainId?: string;
  chainIdMatched?: boolean;
  blockNumber?: string;
  latencyMs: number;
  rateLimited: boolean;
  error?: string;
}

export interface InterceptedRpcGroup {
  method: string;
  endpointsRedacted: string[];
  totalCalls: number;
  failedCalls: number;
  recoveredByFallback: boolean;
  maxLatencyMs: number;
  lastErrorSummary?: string;
}

export interface Web3ProbeResult {
  activeRpcs: ActiveRpcProbeItem[];
  interceptedRpcGroups: InterceptedRpcGroup[];
  wsErrorCount: number;
  walletProbes: Record<string, WalletViewportProbe>;
}

export interface AiDiagnosis {
  enabled: boolean;
  visionIncluded: boolean;
  status: 'ok' | 'skipped' | 'degraded_timeout_or_error';
  model?: string;
  executiveSummary?: string;
  topFixes: Array<{
    relatedIssueIds: string[];
    rootCause: string;
    suggestedFix: string;
  }>;
}

export interface AiSafePayload {
  targetType: TargetType;
  lang: Language;
  verdict: ReleaseVerdict;
  score: number | null;
  counts: { P0: number; P1: number; P2: number };
  issues: Array<{
    id: string;
    severity: Severity;
    category: IssueCategory;
    viewport: string;
    occurrences: number;
    title: string;
    hostMaskedDetail: string;
    selector?: string;
  }>;
}

export interface CategoryDeduction {
  raw: number;
  capped: number;
  cap: number;
}

export interface LinksReport {
  sourceViewport: string | null;
  skippedReason?: 'no_ok_viewport';
  checkedCount: number;
  truncatedCount: number;
  deadLinks: Array<{
    redactedUrl: string;
    status: number | 'TIMEOUT' | 'NETWORK_ERROR';
    text: string;
  }>;
  unverifiedLinks: Array<{
    redactedUrl: string;
    status: number | 'TIMEOUT' | 'BUDGET_TRUNCATED' | 'NETWORK_ERROR';
    text: string;
  }>;
}

export interface TargetReport {
  targetId: string;
  name: string;
  redactedUrl: string;
  type: TargetType;
  lang: Language;
  checkedAt: string;
  durationMs: number;
  verdict: ReleaseVerdict;
  partialBlock: boolean;
  score: number | null;
  deductionSummary: {
    rawTotal: number;
    cappedTotal: number;
    byCategory: Partial<Record<IssueCategory, CategoryDeduction>>;
  };
  counts: { P0: number; P1: number; P2: number };
  viewports: Record<string, ViewportSnapshot>;
  links: LinksReport;
  web3?: Web3ProbeResult;
  issues: Issue[];
  aiDiagnosis: AiDiagnosis;
}

export interface InspectionReport {
  toolVersion: string;
  generatedAt: string;
  targets: TargetReport[];
}

export interface ViewportConfig {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
}

export interface AuthConfig {
  httpCredentials?: {
    username: string;
    password: string;
  };
  extraHTTPHeaders?: Record<string, string>;
  storageStatePath?: string;
}

export interface RpcEndpointConfig {
  name: string;
  url: string;
  expectedChainId?: string;
}

export interface Web3Config {
  enabled: boolean;
  walletTriggerSelector?: string;
  expectedWalletModalSelectors: string[];
  rpcEndpoints: RpcEndpointConfig[];
}

export interface ResolvedTargetConfig {
  id: string;
  name: string;
  url: string;
  type: TargetType;
  lang: Language;
  timeoutMs: number;
  sameOriginLinkTimeoutMs: number;
  crossOriginLinkTimeoutMs: number;
  maxLinksToCheck: number;
  rpcLatencyWarnMs: number;
  rpcLatencyFailMs: number;
  viewports: ViewportConfig[];
  ignoreConsolePatterns: string[];
  ignoreUrlPatterns: string[];
  auth?: AuthConfig;
  criticalSelectors: string[];
  web3: Web3Config;
}
