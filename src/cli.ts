#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { access, copyFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import pc from 'picocolors';
import { TargetsFileSchema } from './config/schema.js';

export const TOOL_VERSION = '1.0.1';

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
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

export function createBaseProgram(): Command {
  const program = new Command();
  program
    .name('preflight')
    .description('Web3 DApp / SaaS Pre-Launch Automated Inspector')
    .version(TOOL_VERSION);

  program
    .command('setup')
    .description('Install Playwright Chromium browser kernel')
    .action(() => {
      process.exitCode = runSetupCommand();
    });

  program
    .command('init')
    .description('Generate a starter targets.json configuration file')
    .option('-c, --config <path>', 'Destination path', './targets.json')
    .action(async (opts: { config: string }) => {
      process.exitCode = await runInitCommand(opts.config);
    });

  return program;
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await createBaseProgram().parseAsync(process.argv);
}
