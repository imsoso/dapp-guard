import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createDemoState, handleAuxRequest, handleMainRequest } from '../demo/server.js';

function createMockReqRes(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}) {
  const req = new EventEmitter() as IncomingMessage;
  req.method = options.method ?? 'GET';
  req.url = options.url;
  req.headers = options.headers ?? {};

  let statusCode = 200;
  const resHeaders: Record<string, string> = {};
  let resBody = '';

  const res = {
    setHeader(k: string, v: string) {
      resHeaders[k.toLowerCase()] = v;
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          resHeaders[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    end(chunk?: string) {
      if (chunk) resBody += chunk;
    },
  } as unknown as ServerResponse;

  queueMicrotask(() => {
    if (options.body !== undefined) {
      req.emit('data', Buffer.from(options.body, 'utf8'));
    }
    req.emit('end');
  });

  return {
    req,
    res,
    readResult: () => ({ statusCode, headers: resHeaders, body: resBody }),
  };
}

describe('demo/server — dual-port offline handlers (:4173 main & :4174 aux)', () => {
  it('serves /dex-demo with conditional mobile/desktop assets, 8 links, and anti-false-positive traps', async () => {
    const state = createDemoState();
    const { req, res, readResult } = createMockReqRes({ url: '/dex-demo' });
    await handleMainRequest(req, res, state, 'http://127.0.0.1:4174');

    const { statusCode, body } = readResult();
    expect(statusCode).toBe(200);
    expect(body).toContain('AcmeSwap');
    expect(body).toContain('ticker-carousel');
    expect(body).toContain('settings-drawer');
    expect(body).toContain('token-pair-bar');
    expect(body).toContain('/docs/tokenomics-and-vesting-schedule');
    expect(body).toContain('http://127.0.0.1:4174/social');

    // Count <a href= links: exactly 8 links
    const linkMatches = body.match(/<a\s+href=/g) ?? [];
    expect(linkMatches).toHaveLength(8);
  });

  it('returns 404 for broken docs routes and 200 for healthy semantic routes', async () => {
    const state = createDemoState();

    const dead = createMockReqRes({ url: '/docs/tokenomics' });
    await handleMainRequest(dead.req, dead.res, state, 'http://127.0.0.1:4174');
    expect(dead.readResult().statusCode).toBe(404);

    const alive = createMockReqRes({ url: '/docs/tokenomics-and-vesting-schedule' });
    await handleMainRequest(alive.req, alive.res, state, 'http://127.0.0.1:4174');
    expect(alive.readResult().statusCode).toBe(200);
  });

  it('serves 403 on /social, rate-limited 429/-32005 on /v2/demoSecretKey*, Batch RPC on healthy keys, and Mock LLM on /v1/chat/completions', async () => {
    const state = createDemoState();

    const social = createMockReqRes({ url: '/social' });
    await handleAuxRequest(social.req, social.res, state);
    expect(social.readResult().statusCode).toBe(403);

    const rateLimited = createMockReqRes({
      method: 'POST',
      url: '/v2/demoSecretKey123456',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    await handleAuxRequest(rateLimited.req, rateLimited.res, state);
    expect(rateLimited.readResult().statusCode).toBe(429);
    expect(JSON.parse(rateLimited.readResult().body).error.code).toBe(-32005);

    const batchOk = createMockReqRes({
      method: 'POST',
      url: '/v2/backupKey1234567890',
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] },
      ]),
    });
    await handleAuxRequest(batchOk.req, batchOk.res, state);
    expect(batchOk.readResult().statusCode).toBe(200);
    const batchJson = JSON.parse(batchOk.readResult().body);
    expect(batchJson).toHaveLength(2);
    expect(batchJson[0].result).toBe('0x1');

    const llm = createMockReqRes({
      method: 'POST',
      url: '/v1/chat/completions',
      body: JSON.stringify({
        model: 'mock-gpt-4o-mini',
        messages: [{ role: 'user', content: '{"lang":"zh"}' }],
      }),
    });
    await handleAuxRequest(llm.req, llm.res, state);
    expect(llm.readResult().statusCode).toBe(200);
    const llmJson = JSON.parse(llm.readResult().body);
    const parsedContent = JSON.parse(llmJson.choices[0].message.content);
    expect(parsedContent.executiveSummary).toContain('429');
    expect(parsedContent.topFixes.length).toBeGreaterThan(0);
  });
});
