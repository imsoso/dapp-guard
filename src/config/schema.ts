import { z } from 'zod';

export const DEFAULT_VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false },
  { name: 'mobile', width: 390, height: 844, isMobile: true },
] as const;

export const DEFAULT_IGNORE_CONSOLE_PATTERNS = [
  'Download the React DevTools',
  'Third-party cookie will be blocked',
  "Failed to launch 'wc:' because the scheme does not have a registered handler",
];

export const DEFAULT_IGNORE_URL_PATTERNS = [
  'google-analytics.com',
  'googletagmanager.com',
  'sentry.io',
];

export const DEFAULT_WALLET_MODAL_SELECTORS = [
  '[data-rk]',
  'w3m-modal',
  'wcm-modal',
  'appkit-modal',
  'onboard-v2',
  '[data-testid="rk-connect-modal"]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '.wallet-modal',
];

export const ViewportSchema = z.object({
  name: z.string().min(1),
  width: z.number().int().min(200).max(7680),
  height: z.number().int().min(200).max(4320),
  isMobile: z.boolean().default(false),
});

export const AuthSchema = z.object({
  httpCredentials: z
    .object({
      username: z.string(),
      password: z.string(),
    })
    .optional(),
  extraHTTPHeaders: z.record(z.string(), z.string()).optional(),
  storageStatePath: z.string().min(1).optional(),
});

export const RpcEndpointSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  expectedChainId: z
    .string()
    .regex(/^0x[0-9a-fA-F]+$|^\d+$/, 'expectedChainId must be hex (0x...) or decimal chain ID')
    .optional(),
});

export const Web3ConfigSchema = z.object({
  enabled: z.boolean().optional(),
  walletTriggerSelector: z.string().min(1).optional(),
  expectedWalletModalSelectors: z.array(z.string().min(1)).optional(),
  rpcEndpoints: z.array(RpcEndpointSchema).optional(),
});

export const DefaultsSchema = z.object({
  lang: z.enum(['en', 'zh']).default('en'),
  timeoutMs: z.number().int().min(1000).max(15000).default(9000),
  sameOriginLinkTimeoutMs: z.number().int().min(300).max(4500).default(2000),
  crossOriginLinkTimeoutMs: z.number().int().min(300).max(4500).default(4000),
  maxLinksToCheck: z.number().int().min(0).max(200).default(30),
  rpcLatencyWarnMs: z.number().int().min(100).max(10000).default(1500),
  rpcLatencyFailMs: z.number().int().min(200).max(15000).default(4000),
  viewports: z.array(ViewportSchema).min(1).default([...DEFAULT_VIEWPORTS]),
  ignoreConsolePatterns: z.array(z.string()).default([...DEFAULT_IGNORE_CONSOLE_PATTERNS]),
  ignoreUrlPatterns: z.array(z.string()).default([...DEFAULT_IGNORE_URL_PATTERNS]),
});

export const TargetEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().url(),
  type: z.enum(['web3-dapp', 'saas']).default('web3-dapp'),
  lang: z.enum(['en', 'zh']).optional(),
  timeoutMs: z.number().int().min(1000).max(15000).optional(),
  sameOriginLinkTimeoutMs: z.number().int().min(300).max(4500).optional(),
  crossOriginLinkTimeoutMs: z.number().int().min(300).max(4500).optional(),
  maxLinksToCheck: z.number().int().min(0).max(200).optional(),
  rpcLatencyWarnMs: z.number().int().min(100).max(10000).optional(),
  rpcLatencyFailMs: z.number().int().min(200).max(15000).optional(),
  viewports: z.array(ViewportSchema).min(1).optional(),
  ignoreConsolePatterns: z.array(z.string()).optional(),
  ignoreUrlPatterns: z.array(z.string()).optional(),
  auth: AuthSchema.optional(),
  criticalSelectors: z.array(z.string().min(1)).default([]),
  web3: Web3ConfigSchema.optional(),
});

export const TargetsFileSchema = z.object({
  defaults: DefaultsSchema.default({}),
  targets: z.array(TargetEntrySchema).min(1),
});

export type TargetsFileInput = z.input<typeof TargetsFileSchema>;
export type TargetsFileParsed = z.output<typeof TargetsFileSchema>;
