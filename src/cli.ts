#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import ora from 'ora';
import pLimit from 'p-limit';
import pc from 'picocolors';
import type { BrowserContext } from 'playwright';
import { generateAiDiagnosis, resolveAiConfigFromEnv } from './ai/client.js';
import {
  buildSingleCheckTarget,
  ConfigValidationError,
  loadTargetsFromFile,
  parseCliHeaderList,
} from './config/loader.js';
import { TargetsFileSchema } from './config/schema.js';
import {
  BrowserNotInstalledError,
  launchSharedBrowser,
  type BrowserLaunchOptions,
} from './core/browser.js';
import {
  buildTargetFatalErrorResult,
  inspectTarget,
  type TargetInspectionArtifacts,
} from './core/runner.js';
import { renderHtmlReport } from './reporters/html.js';
import { renderJsonReport } from './reporters/json.js';
import { renderMarkdownReport } from './reporters/markdown.js';
import {
  renderInconclusiveWarningBox,
  renderTargetTerminalSummary,
} from './reporters/terminal.js';
import type { InspectionReport, Language, ResolvedTargetConfig, TargetReport } from './types.js';
import { getMessages } from './utils/i18n.js';

export const TOOL_VERSION = '1.0.1';

type ReportFormat = 'html' | 'md' | 'json';

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function defaultTimestampOutDir(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `./reports/${stamp}`;
}

function parseReportFormats(rawFormat: string): Set<ReportFormat> {
  const parts = rawFormat
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new ConfigValidationError('--format must specify at least one of: html, md, json');
  }
  const allowed = new Set<ReportFormat>(['html', 'md', 'json']);
  const selected = new Set<ReportFormat>();
  for (const p of parts) {
    if (!allowed.has(p as ReportFormat)) {
      throw new ConfigValidationError(
        `Unsupported report format "${p}". Allowed formats: html, md, json.`,
      );
    }
    selected.add(p as ReportFormat);
  }
  return selected;
}

function parseLanguageOption(rawLang?: string): Language | undefined {
  if (rawLang === undefined) return undefined;
  if (rawLang !== 'en' && rawLang !== 'zh') {
    throw new ConfigValidationError(`Invalid --lang "${rawLang}". Expected "en" or "zh".`);
  }
  return rawLang;
}

function openFileInDefaultApp(filePath: string): void {
  const abs = resolve(filePath);
  if (process.platform === 'darwin') {
    const child = spawn('open', [abs], { detached: true, stdio: 'ignore' });
    child.unref();
  } else if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', abs], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [abs], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

export async function runInitCommand(targetPath = './targets.json'): Promise<number> {
  const dest = resolve(targetPath);
  if (await fileExists(dest)) {
    console.error(pc.red(`✖ File already exists: ${dest}`));
    return 1;
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const exampleCandidate = resolve(here, '../targets.example.json');
  if (await fileExists(exampleCandidate)) {
    await copyFile(exampleCandidate, dest);
  } else {
    const sample = TargetsFileSchema.parse({
      targets: [
        {
          id: 'staging-dapp',
          name: 'Example DApp Staging',
          url: 'https://staging.example.com',
          type: 'web3-dapp',
        },
      ],
    });
    await writeFile(dest, `${JSON.stringify(sample, null, 2)}\n`, 'utf8');
  }
  console.log(pc.green(`✔ Created sample configuration at ${dest}`));
  return 0;
}

export function runSetupCommand(): number {
  console.log(pc.cyan('⚡ Installing Playwright Chromium browser kernel...'));
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const res = spawnSync(npxBin, ['playwright', 'install', 'chromium'], {
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(pc.red('✖ Failed to install Playwright Chromium.'));
    return 1;
  }
  console.log(pc.green('✔ Playwright Chromium installed and ready.'));
  return 0;
}

export interface CommonCliFlags {
  out?: string;
  format?: string;
  lang?: string;
  web3?: boolean;
  rpc?: string[];
  header?: string[];
  ai?: boolean;
  aiVision?: boolean;
  model?: string;
  concurrency?: string;
  timeout?: string;
  strict?: boolean;
  open?: boolean;
}

export interface CliRuntimeDeps {
  env?: NodeJS.ProcessEnv;
  browserOptions?: BrowserLaunchOptions;
  fetchFn?: typeof fetch;
  beforeContextAuthRoute?: (context: BrowserContext) => Promise<void>;
  stabilizeWaitMs?: number;
  collectionBudgetMs?: number;
  aiTimeoutMs?: number;
  log?: (line: string) => void;
  errLog?: (line: string) => void;
  enableSpinner?: boolean;
}

export function parseStrictIntegerFlag(
  rawValue: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  if (rawValue === undefined) return undefined;
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigValidationError(
      `Invalid ${flagName} "${rawValue}". Expected an integer between ${min} and ${max}.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigValidationError(
      `${flagName} must be an integer between ${min} and ${max} (received ${rawValue}).`,
    );
  }
  return parsed;
}

function detectExplicitNoAiAndVisionConflict(rawArgv: string[], flags: CommonCliFlags): boolean {
  if (!flags.aiVision) return false;
  if (rawArgv.includes('--no-ai')) return true;
  if (flags.ai === false) return true;
  return false;
}

function detectExplicitWeb3Flag(rawArgv: string[], flags: CommonCliFlags): boolean | undefined {
  if (rawArgv.includes('--no-web3')) return false;
  if (rawArgv.includes('--web3')) return true;
  return flags.web3;
}

function detectExplicitAiFlag(rawArgv: string[], flags: CommonCliFlags): boolean | undefined {
  if (rawArgv.includes('--no-ai')) return false;
  if (rawArgv.includes('--ai')) return true;
  return flags.ai;
}

async function executeTargetsPipeline(
  targets: ResolvedTargetConfig[],
  flags: CommonCliFlags,
  rawArgv: string[],
  mode: 'check' | 'run',
  deps: CliRuntimeDeps,
): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const env = deps.env ?? process.env;
  const formats = parseReportFormats(flags.format ?? 'html,md,json');
  const outDir = resolve(flags.out ?? defaultTimestampOutDir());
  const concurrency =
    parseStrictIntegerFlag(flags.concurrency, '--concurrency', 1, 32) ?? 2;

  const explicitAi = detectExplicitAiFlag(rawArgv, flags);
  const aiConfig = resolveAiConfigFromEnv(
    {
      ai: explicitAi,
      aiVision: flags.aiVision,
      model: flags.model,
    },
    env,
  );
  if (deps.fetchFn) aiConfig.fetchFn = deps.fetchFn;
  if (deps.aiTimeoutMs !== undefined) aiConfig.timeoutMs = deps.aiTimeoutMs;

  const primaryLang = targets[0]?.lang ?? 'en';
  const msg = getMessages(primaryLang);

  if (aiConfig.vision) {
    log(pc.yellow(msg.terminal.visionPrivacyNotice));
  }
  if (aiConfig.enabled && (!aiConfig.apiKey || !aiConfig.model)) {
    log(
      pc.dim(
        !aiConfig.apiKey
          ? 'ℹ AI skipped: PREFLIGHT_AI_API_KEY not set.'
          : 'ℹ AI skipped: model not specified (--model or PREFLIGHT_AI_MODEL).',
      ),
    );
  }

  const aiModeLabel =
    !aiConfig.enabled || !aiConfig.apiKey || !aiConfig.model
      ? 'Disabled / Skipped (Deterministic Only)'
      : aiConfig.vision
        ? `Allowlist Text + First-Fold Vision (${aiConfig.model})`
        : `Allowlist Text Only (<TARGET_HOST> & keys redacted · ${aiConfig.model})`;

  const useSpinner =
    (deps.enableSpinner ?? Boolean(process.stdout.isTTY)) && mode === 'check';
  const spinner = useSpinner
    ? ora(`Inspecting ${targets[0]?.url ?? 'target'}...`).start()
    : null;

  const browser = await launchSharedBrowser(deps.browserOptions);
  const targetReports: TargetReport[] = [];
  const artifactsByTargetId: Record<string, TargetInspectionArtifacts> = {};

  try {
    const limit = pLimit(mode === 'check' ? 1 : concurrency);
    const results = await Promise.all(
      targets.map((target) =>
        limit(async () => {
          const targetStart = Date.now();
          const targetOutDir =
            targets.length > 1 ? join(outDir, target.id) : outDir;
          try {
            return await inspectTarget(target, {
              browser,
              outputDir: targetOutDir,
              stabilizeWaitMs: deps.stabilizeWaitMs,
              collectionBudgetMs: deps.collectionBudgetMs,
              fetchFn: deps.fetchFn,
              beforeContextAuthRoute: deps.beforeContextAuthRoute,
              aiDiagnoseHook: async (prelim, rawUrl, artifacts) =>
                generateAiDiagnosis(prelim, rawUrl, artifacts, aiConfig),
            });
          } catch (err) {
            return buildTargetFatalErrorResult(target, err, Date.now() - targetStart);
          }
        }),
      ),
    );

    spinner?.stop();

    for (const res of results) {
      targetReports.push(res.report);
      artifactsByTargetId[res.report.targetId] = res.artifacts;
      log(renderTargetTerminalSummary(res.report, { aiModeLabel }));
    }
  } finally {
    spinner?.stop();
    await browser.close();
  }

  const inspectionReport: InspectionReport = {
    toolVersion: TOOL_VERSION,
    generatedAt: new Date().toISOString(),
    targets: targetReports,
  };

  await mkdir(outDir, { recursive: true });
  log('');

  let htmlOutPath: string | undefined;
  if (formats.has('html')) {
    const htmlContent = await renderHtmlReport(inspectionReport, {
      artifactsByTargetId,
      outputDir: outDir,
    });
    htmlOutPath = join(outDir, 'report.html');
    await writeFile(htmlOutPath, htmlContent, 'utf8');
    log(`📄 HTML Report : ${htmlOutPath}${flags.open ? ' (opening...)' : ''}`);
  }

  if (formats.has('md')) {
    const mdPath = join(outDir, 'report.md');
    await writeFile(mdPath, renderMarkdownReport(inspectionReport), 'utf8');
    log(`📝 Markdown    : ${mdPath}`);
  }

  if (formats.has('json')) {
    const jsonPath = join(outDir, 'report.json');
    await writeFile(jsonPath, renderJsonReport(inspectionReport), 'utf8');
    log(`📦 Raw JSON    : ${jsonPath}`);
  }

  if (flags.open && htmlOutPath) {
    openFileInDefaultApp(htmlOutPath);
  }

  const anyBlock = targetReports.some((r) => r.verdict === 'BLOCK');
  const anyInconclusive = targetReports.some((r) => r.verdict === 'INCONCLUSIVE');

  if (flags.strict) {
    if (anyBlock || anyInconclusive) {
      return 2;
    }
    return 0;
  }

  if (anyInconclusive) {
    log(renderInconclusiveWarningBox(primaryLang));
  }

  return 0;
}

function attachSharedOptions(cmd: Command): Command {
  return cmd
    .option('-o, --out <dir>', 'Report and screenshot output directory')
    .option('-f, --format <types>', 'Comma-separated output formats (html,md,json)', 'html,md,json')
    .option('-l, --lang <lang>', 'Output language (en|zh)')
    .option('--web3', 'Enable read-only Web3 RPC and wallet probes')
    .option('--no-web3', 'Disable Web3 probes')
    .option('--rpc <urls...>', 'Additional RPC endpoints for parallel active probing (use "$ENV_VAR")')
    .option('-H, --header <headers...>', 'Same-origin isolated custom HTTP headers ("Key: Value" or "$ENV_VAR")')
    .option('--ai', 'Enable allowlist-redacted AI diagnosis')
    .option('--no-ai', 'Disable AI diagnosis')
    .option('--ai-vision', 'Include compressed first-fold screenshots in AI diagnosis (do NOT use on confidential Staging)')
    .option('--model <name>', 'OpenAI-compatible model name (defaults to PREFLIGHT_AI_MODEL)')
    .option('--concurrency <n>', 'Max concurrent targets in run mode (1-32)', '2')
    .option(
      '--timeout <ms>',
      'Per-viewport navigation timeout in ms (1000-15000; bounded by 19s total collection budget)',
    )
    .option('--strict', 'CI gate mode: exit with code 2 on BLOCK or INCONCLUSIVE', false)
    .option('--open', 'Open report.html in default browser after completion', false);
}

/**
 * Runs the CLI against an explicit argv array and returns its standardized exit code (0 / 1 / 2).
 */
export async function runCli(
  argv: string[],
  deps: CliRuntimeDeps = {},
): Promise<number> {
  const errLog = deps.errLog ?? ((s: string) => console.error(s));
  const env = deps.env ?? process.env;
  let exitCode = 0;

  const program = new Command();
  program
    .name('preflight')
    .description('Web3 DApp / SaaS Pre-Launch Automated Inspector')
    .version(TOOL_VERSION)
    .exitOverride();

  program
    .command('setup')
    .description('Install Playwright Chromium browser kernel')
    .action(() => {
      exitCode = runSetupCommand();
    });

  program
    .command('init')
    .description('Generate a starter targets.json configuration file')
    .option('-c, --config <path>', 'Destination path', './targets.json')
    .action(async (opts: { config: string }) => {
      exitCode = await runInitCommand(opts.config);
    });

  attachSharedOptions(
    program
      .command('check <url>')
      .description('Zero-config single URL pre-launch inspection'),
  ).action(async (rawUrl: string, flags: CommonCliFlags) => {
    if (detectExplicitNoAiAndVisionConflict(argv, flags)) {
      throw new ConfigValidationError(
        'Conflicting CLI flags: --no-ai and --ai-vision cannot be used together.',
      );
    }

    const lang = parseLanguageOption(flags.lang) ?? 'en';
    const timeoutMs = parseStrictIntegerFlag(flags.timeout, '--timeout', 1000, 15000);
    parseStrictIntegerFlag(flags.concurrency, '--concurrency', 1, 32);

    const extraHeaders = parseCliHeaderList(flags.header ?? [], env);
    const web3Enabled = detectExplicitWeb3Flag(argv, flags) ?? true;

    const target = buildSingleCheckTarget(
      rawUrl,
      {
        lang,
        timeoutMs,
        web3Enabled,
        extraRpcUrls: flags.rpc,
        extraHeaders,
      },
      env,
    );

    exitCode = await executeTargetsPipeline([target], flags, argv, 'check', deps);
  });

  attachSharedOptions(
    program
      .command('run')
      .description('Batch inspect targets from targets.json')
      .option('-c, --config <path>', 'Path to targets.json config file', './targets.json'),
  ).action(async (flags: CommonCliFlags & { config: string }) => {
    if (detectExplicitNoAiAndVisionConflict(argv, flags)) {
      throw new ConfigValidationError(
        'Conflicting CLI flags: --no-ai and --ai-vision cannot be used together.',
      );
    }

    const lang = parseLanguageOption(flags.lang);
    const timeoutMs = parseStrictIntegerFlag(flags.timeout, '--timeout', 1000, 15000);
    parseStrictIntegerFlag(flags.concurrency, '--concurrency', 1, 32);

    const extraHeaders = parseCliHeaderList(flags.header ?? [], env);
    const web3Enabled = detectExplicitWeb3Flag(argv, flags);

    const targets = await loadTargetsFromFile(
      flags.config,
      {
        lang,
        timeoutMs,
        web3Enabled,
        extraRpcUrls: flags.rpc,
        extraHeaders,
      },
      env,
    );

    exitCode = await executeTargetsPipeline(targets, flags, argv, 'run', deps);
  });

  try {
    await program.parseAsync(argv);
    return exitCode;
  } catch (err) {
    // Commander throws CommanderError on --help / --version
    const code = (err as { code?: string })?.code;
    if (code === 'commander.helpDisplayed' || code === 'commander.version') {
      return 0;
    }
    if (err instanceof ConfigValidationError || err instanceof BrowserNotInstalledError) {
      errLog(pc.red(`✖ ${err.message}`));
      return 1;
    }
    errLog(pc.red(`✖ ${(err as Error)?.message ?? String(err)}`));
    return 1;
  }
}

function resolveRealPathOrFallback(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function isMainEntrypoint(argv1: string | undefined, metaUrl: string): boolean {
  if (!argv1) return false;
  return resolveRealPathOrFallback(argv1) === resolveRealPathOrFallback(fileURLToPath(metaUrl));
}

if (isMainEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runCli(process.argv);
}
