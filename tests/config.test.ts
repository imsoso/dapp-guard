import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSingleCheckTarget,
  ConfigValidationError,
  loadTargetsFromFile,
  parseCliHeaderList,
  resolveEnvPlaceholders,
} from '../src/config/loader.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('config/loader & schema — $ENV_VAR resolution and target priority rules', () => {
  it('resolves exact and inline $ENV_VAR / ${ENV_VAR} placeholders', () => {
    const env = {
      RPC_KEY: 'secretRpc999',
      BYPASS_TOKEN: 'tok_abc',
    };

    const resolved = resolveEnvPlaceholders(
      {
        token: '$BYPASS_TOKEN',
        rpc: 'https://eth.example.io/v2/${RPC_KEY}',
      },
      env,
    );

    expect(resolved).toEqual({
      token: 'tok_abc',
      rpc: 'https://eth.example.io/v2/secretRpc999',
    });
  });

  it('throws ConfigValidationError when referenced environment variable is missing', () => {
    expect(() =>
      resolveEnvPlaceholders({ password: '$MISSING_SECRET_VAR' }, {}),
    ).toThrow(ConfigValidationError);
  });

  it('loads targets.json, merges defaults, normalizes chainId, and honors CLI web3 override priority', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'preflight-cfg-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'targets.json');

    await writeFile(
      cfgPath,
      JSON.stringify({
        defaults: {
          lang: 'zh',
          timeoutMs: 8500,
        },
        targets: [
          {
            id: 'dex',
            name: 'Dex Staging',
            url: 'https://staging.dex.example',
            type: 'web3-dapp',
            auth: {
              extraHTTPHeaders: {
                'x-bypass': '$WAF_TOKEN',
              },
            },
            web3: {
              enabled: true,
              rpcEndpoints: [
                {
                  name: 'Arbitrum',
                  url: '$ARB_RPC',
                  expectedChainId: '42161',
                },
              ],
            },
          },
          {
            id: 'marketing',
            name: 'Marketing Landing',
            url: 'https://www.saas.example',
            type: 'saas',
          },
        ],
      }),
      'utf8',
    );

    const env = {
      WAF_TOKEN: 'bypass-123',
      ARB_RPC: 'https://arb1.arbitrum.io/rpc',
    };

    const targets = await loadTargetsFromFile(cfgPath, {}, env);
    expect(targets).toHaveLength(2);
    expect(targets[0]!.lang).toBe('zh');
    expect(targets[0]!.timeoutMs).toBe(8500);
    expect(targets[0]!.auth?.extraHTTPHeaders).toEqual({ 'x-bypass': 'bypass-123' });
    expect(targets[0]!.web3.enabled).toBe(true);
    expect(targets[0]!.web3.rpcEndpoints[0]!.expectedChainId).toBe('0xa4b1');
    expect(targets[1]!.web3.enabled).toBe(false);

    // Explicit CLI --no-web3 overrides target.web3.enabled
    const overridden = await loadTargetsFromFile(cfgPath, { web3Enabled: false }, env);
    expect(overridden[0]!.web3.enabled).toBe(false);
  });

  it('builds single check target and parses --header with env placeholders', () => {
    const env = {
      STAGE_HEADER: 'x-stage-token: s3cr3t',
      DEMO_RPC: 'http://127.0.0.1:4174/v2/demoSecretKey123456',
    };
    const headers = parseCliHeaderList(['$STAGE_HEADER'], env);
    const target = buildSingleCheckTarget(
      'http://127.0.0.1:4173/dex-demo',
      {
        lang: 'zh',
        extraRpcUrls: ['$DEMO_RPC'],
        extraHeaders: headers,
      },
      env,
    );

    expect(target.web3.enabled).toBe(true);
    expect(target.web3.rpcEndpoints[0]!.url).toBe('http://127.0.0.1:4174/v2/demoSecretKey123456');
    expect(target.auth?.extraHTTPHeaders).toEqual({ 'x-stage-token': 's3cr3t' });
  });
});
