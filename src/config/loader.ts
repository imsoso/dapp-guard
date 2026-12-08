import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Language, ResolvedTargetConfig, RpcEndpointConfig } from '../types.js';
import {
  DEFAULT_IGNORE_CONSOLE_PATTERNS,
  DEFAULT_IGNORE_URL_PATTERNS,
  DEFAULT_VIEWPORTS,
  DEFAULT_WALLET_MODAL_SELECTORS,
  TargetsFileSchema,
} from './schema.js';

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

const EXACT_ENV_RE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;
const INLINE_ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Resolves `$ENV_VAR` and `${ENV_VAR}` placeholders recursively across strings, arrays, and objects.
 * Throws ConfigValidationError when a referenced environment variable is missing or empty.
 */
export function resolveEnvPlaceholders<T>(
  input: T,
  env: NodeJS.ProcessEnv = process.env,
  fieldPath = 'root',
): T {
  if (typeof input === 'string') {
    const exactMatch = input.match(EXACT_ENV_RE);
    if (exactMatch) {
      const varName = (exactMatch[1] ?? exactMatch[2])!;
      const resolved = env[varName];
      if (resolved === undefined || resolved === '') {
        throw new ConfigValidationError(
          `Missing required environment variable "$${varName}" referenced at ${fieldPath}`,
        );
      }
      return resolved as unknown as T;
    }

    if (input.includes('$')) {
      const replaced = input.replace(INLINE_ENV_RE, (_full, braced, bare) => {
        const varName = (braced ?? bare) as string;
        const resolved = env[varName];
        if (resolved === undefined || resolved === '') {
          throw new ConfigValidationError(
            `Missing required environment variable "$${varName}" referenced at ${fieldPath}`,
          );
        }
        return resolved;
      });
      return replaced as unknown as T;
    }

    return input;
  }

  if (Array.isArray(input)) {
    return input.map((item, idx) =>
      resolveEnvPlaceholders(item, env, `${fieldPath}[${idx}]`),
    ) as unknown as T;
  }

  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = resolveEnvPlaceholders(v, env, `${fieldPath}.${k}`);
    }
    return out as T;
  }

  return input;
}

export interface CliTargetOverrides {
  lang?: Language;
  timeoutMs?: number;
  web3Enabled?: boolean; // explicit --web3 or --no-web3
  extraRpcUrls?: string[];
  extraHeaders?: Record<string, string>;
}

export function normalizeChainIdHex(chainId?: string): string | undefined {
  if (!chainId) return undefined;
  const trimmed = chainId.trim();
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return `0x${BigInt(trimmed).toString(16)}`;
  }
  if (/^\d+$/.test(trimmed)) {
    return `0x${BigInt(trimmed).toString(16)}`;
  }
  return trimmed.toLowerCase();
}

export async function loadTargetsFromFile(
  configPath: string,
  overrides: CliTargetOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedTargetConfig[]> {
  const absPath = resolve(configPath);
  const baseDir = dirname(absPath);

  let rawText: string;
  try {
    rawText = await readFile(absPath, 'utf8');
  } catch (err) {
    throw new ConfigValidationError(
      `Cannot read config file "${absPath}": ${(err as Error).message}`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    throw new ConfigValidationError(
      `Invalid JSON in "${absPath}": ${(err as Error).message}`,
    );
  }

  const envResolved = resolveEnvPlaceholders(rawJson, env, 'config');
  const parsedResult = TargetsFileSchema.safeParse(envResolved);
  if (!parsedResult.success) {
    const details = parsedResult.error.issues
      .map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`)
      .join('; ');
    throw new ConfigValidationError(`Invalid configuration in "${absPath}": ${details}`);
  }

  const { defaults, targets } = parsedResult.data;

  return targets.map((t) => {
    // Priority: CLI explicit --web3/--no-web3 > target.web3.enabled > target.type default
    const web3Enabled =
      overrides.web3Enabled !== undefined
        ? overrides.web3Enabled
        : t.web3?.enabled !== undefined
          ? t.web3.enabled
          : t.type === 'web3-dapp';

    const extraCliRpcs: RpcEndpointConfig[] = (overrides.extraRpcUrls ?? []).map((u, idx) => ({
      name: `CLI RPC #${idx + 1}`,
      url: resolveEnvPlaceholders(u, env, `--rpc[${idx}]`),
    }));

    const mergedRpcs: RpcEndpointConfig[] = [
      ...(t.web3?.rpcEndpoints ?? []).map((r) => ({
        ...r,
        expectedChainId: normalizeChainIdHex(r.expectedChainId),
      })),
      ...extraCliRpcs,
    ];

    const mergedHeaders = {
      ...(t.auth?.extraHTTPHeaders ?? {}),
      ...(overrides.extraHeaders ?? {}),
    };

    const storageStatePath = t.auth?.storageStatePath
      ? resolve(baseDir, t.auth.storageStatePath)
      : undefined;

    return {
      id: t.id,
      name: t.name,
      url: t.url,
      type: t.type,
      lang: overrides.lang ?? t.lang ?? defaults.lang,
      timeoutMs: overrides.timeoutMs ?? t.timeoutMs ?? defaults.timeoutMs,
      sameOriginLinkTimeoutMs: t.sameOriginLinkTimeoutMs ?? defaults.sameOriginLinkTimeoutMs,
      crossOriginLinkTimeoutMs: t.crossOriginLinkTimeoutMs ?? defaults.crossOriginLinkTimeoutMs,
      maxLinksToCheck: t.maxLinksToCheck ?? defaults.maxLinksToCheck,
      rpcLatencyWarnMs: t.rpcLatencyWarnMs ?? defaults.rpcLatencyWarnMs,
      rpcLatencyFailMs: t.rpcLatencyFailMs ?? defaults.rpcLatencyFailMs,
      viewports: t.viewports ?? defaults.viewports,
      ignoreConsolePatterns: t.ignoreConsolePatterns ?? defaults.ignoreConsolePatterns,
      ignoreUrlPatterns: t.ignoreUrlPatterns ?? defaults.ignoreUrlPatterns,
      auth:
        t.auth?.httpCredentials || Object.keys(mergedHeaders).length > 0 || storageStatePath
          ? {
              httpCredentials: t.auth?.httpCredentials,
              extraHTTPHeaders:
                Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
              storageStatePath,
            }
          : undefined,
      criticalSelectors: t.criticalSelectors,
      web3: {
        enabled: web3Enabled,
        walletTriggerSelector: t.web3?.walletTriggerSelector,
        expectedWalletModalSelectors:
          t.web3?.expectedWalletModalSelectors ?? [...DEFAULT_WALLET_MODAL_SELECTORS],
        rpcEndpoints: mergedRpcs,
      },
    };
  });
}

export function parseCliHeaderList(
  rawHeaders: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < rawHeaders.length; i++) {
    const resolved = resolveEnvPlaceholders(rawHeaders[i]!, env, `--header[${i}]`);
    const colonIdx = resolved.indexOf(':');
    if (colonIdx <= 0) {
      throw new ConfigValidationError(
        `Invalid --header format "${rawHeaders[i]}". Expected "Header-Name: value".`,
      );
    }
    const name = resolved.slice(0, colonIdx).trim();
    const value = resolved.slice(colonIdx + 1).trim();
    if (!name) {
      throw new ConfigValidationError(`Header name cannot be empty in "${rawHeaders[i]}".`);
    }
    out[name] = value;
  }
  return out;
}

export function buildSingleCheckTarget(
  rawUrl: string,
  overrides: CliTargetOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTargetConfig {
  const resolvedUrl = resolveEnvPlaceholders(rawUrl, env, 'url');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(resolvedUrl);
  } catch {
    throw new ConfigValidationError(`Invalid target URL "${rawUrl}". Include http:// or https://.`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ConfigValidationError(`Unsupported URL protocol "${parsedUrl.protocol}". Use http:// or https://.`);
  }

  const web3Enabled = overrides.web3Enabled ?? true; // `check` enables web3 by default per spec
  const rpcEndpoints: RpcEndpointConfig[] = (overrides.extraRpcUrls ?? []).map((u, idx) => {
    const resolvedRpc = resolveEnvPlaceholders(u, env, `--rpc[${idx}]`);
    try {
      const uObj = new URL(resolvedRpc);
      if (uObj.protocol !== 'http:' && uObj.protocol !== 'https:') {
        throw new Error('must be http/https');
      }
    } catch {
      throw new ConfigValidationError(`Invalid --rpc URL at index ${idx}.`);
    }
    return {
      name: `RPC #${idx + 1}`,
      url: resolvedRpc,
    };
  });

  const slug =
    parsedUrl.hostname.replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'target';

  return {
    id: slug,
    name: `${parsedUrl.host}${parsedUrl.pathname === '/' ? '' : parsedUrl.pathname}`,
    url: resolvedUrl,
    type: web3Enabled ? 'web3-dapp' : 'saas',
    lang: overrides.lang ?? 'en',
    timeoutMs: overrides.timeoutMs ?? 9000,
    sameOriginLinkTimeoutMs: 2000,
    crossOriginLinkTimeoutMs: 4000,
    maxLinksToCheck: 30,
    rpcLatencyWarnMs: 1500,
    rpcLatencyFailMs: 4000,
    viewports: [...DEFAULT_VIEWPORTS],
    ignoreConsolePatterns: [...DEFAULT_IGNORE_CONSOLE_PATTERNS],
    ignoreUrlPatterns: [...DEFAULT_IGNORE_URL_PATTERNS],
    auth:
      overrides.extraHeaders && Object.keys(overrides.extraHeaders).length > 0
        ? { extraHTTPHeaders: overrides.extraHeaders }
        : undefined,
    criticalSelectors: [],
    web3: {
      enabled: web3Enabled,
      expectedWalletModalSelectors: [...DEFAULT_WALLET_MODAL_SELECTORS],
      rpcEndpoints,
    },
  };
}
