import { describe, expect, it } from 'vitest';
import {
  buildHostMaskedDetail,
  maskTargetHost,
  redactText,
  redactUrl,
} from '../src/utils/redact.js';

describe('utils/redact — two-layer URL, text, and <TARGET_HOST> redaction', () => {
  it('strips embedded Basic Auth username:password@ from URLs', () => {
    expect(redactUrl('https://staging:superSecretPass@staging.acme.io/app')).toBe(
      'https://staging.acme.io/app',
    );
  });

  it('masks private RPC provider subdomains while keeping main provider domain', () => {
    expect(
      redactUrl('https://shy-purple-mountain.arbitrum-mainnet.quiknode.pro/9f8e7d6c5b4a32109f8e7d6c5b4a3210/'),
    ).toBe('https://<REDACTED>.quiknode.pro/<REDACTED>/');

    expect(redactUrl('https://nd-123-456-789.p2pify.com/3c4d5e6f7a8b9c0d1e2f3a4b')).toBe(
      'https://<REDACTED>.p2pify.com/<REDACTED>',
    );

    expect(redactUrl('https://eth-mainnet.blastapi.io/123e4567-e89b-12d3-a456-426614174000')).toBe(
      'https://<REDACTED>.blastapi.io/<REDACTED>',
    );

    expect(redactUrl('https://nd-999.chainstacklabs.com/AbCdEfGhIjKlMnOpQrStUv12')).toBe(
      'https://<REDACTED>.chainstacklabs.com/<REDACTED>',
    );
  });

  it('redacts API keys after /v1, /v2, /v3, /rpc, /api, UUIDs, long hex, and high-entropy tokens', () => {
    expect(redactUrl('http://127.0.0.1:4174/v2/demoSecretKey123456')).toBe(
      'http://127.0.0.1:4174/v2/<REDACTED>',
    );
    expect(redactUrl('https://mainnet.infura.io/v3/9aa3d95b3bc440fa88ea12eaa4456161')).toBe(
      'https://mainnet.infura.io/v3/<REDACTED>',
    );
    expect(redactUrl('https://rpc.ankr.com/eth/AbcDefGhiJklMnoPqrStuV123')).toBe(
      'https://rpc.ankr.com/eth/<REDACTED>',
    );
    expect(
      redactUrl('https://app.example.io/orders/550e8400-e29b-41d4-a716-446655440000/status'),
    ).toBe('https://app.example.io/orders/<REDACTED>/status');
    expect(
      redactUrl(
        'https://explorer.example.io/tx/0x88df016429689c079f3b2f6ad39fa052532c56795b733da78a91ebe6a713944b',
      ),
    ).toBe('https://explorer.example.io/tx/<REDACTED>');
  });

  it('preserves long semantic letter-and-hyphen paths with zero false positives', () => {
    const semantic = 'https://docs.acme.io/docs/tokenomics-and-vesting-schedule';
    expect(redactUrl(semantic)).toBe(semantic);

    const nestedSemantic =
      'https://acme.io/v2/getting-started-with-cross-chain-liquidity-pools';
    expect(redactUrl(nestedSemantic)).toBe(nestedSemantic);
  });

  it('redacts sensitive query parameters and hash tokens while keeping benign parameters', () => {
    expect(
      redactUrl(
        'https://api.acme.io/quotes?chain=1&api_key=mySecretKey999&jwt=eyJhbGciOiJIUzI1NiJ9&limit=20',
      ),
    ).toBe('https://api.acme.io/quotes?chain=1&api_key=<REDACTED>&jwt=<REDACTED>&limit=20');

    expect(
      redactUrl('https://app.acme.io/callback#access_token=secretOAuthToken123&state=ok'),
    ).toBe('https://app.acme.io/callback#access_token=<REDACTED>&state=ok');
  });

  it('redacts URLs, WSS endpoints, and Bearer tokens inside stack traces and console logs', () => {
    const rawLog =
      'Error: RPC timeout calling https://eth-mainnet.g.alchemy.com/v2/demoSecretKey123456 (wss://shy-node.quiknode.pro/0x1234567890abcdef1234567890abcdef) with Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig.';
    const cleaned = redactText(rawLog);

    expect(cleaned).not.toContain('demoSecretKey123456');
    expect(cleaned).not.toContain('shy-node');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(cleaned).toContain('https://eth-mainnet.g.alchemy.com/v2/<REDACTED>');
    expect(cleaned).toContain('(wss://<REDACTED>.quiknode.pro/<REDACTED>)');
    expect(cleaned).toContain('Bearer <REDACTED>');
  });

  it('masks target host, sibling subdomains, and bare hostnames into <TARGET_HOST>', () => {
    const targetUrl = 'https://app.pr-128.staging.acme.io/swap';
    const raw =
      'CORS failure from app.pr-128.staging.acme.io to https://api.pr-128.staging.acme.io:8443/quote and ws.pr-128.staging.acme.io.';
    const masked = maskTargetHost(raw, targetUrl);

    expect(masked).toBe(
      'CORS failure from <TARGET_HOST> to https://<TARGET_HOST>/quote and <TARGET_HOST>.',
    );
  });

  it('does not over-mask two-part public suffixes like co.uk', () => {
    const targetUrl = 'https://acme.co.uk/pricing';
    const raw = 'Loaded https://api.acme.co.uk/v1/plans and external https://other.co.uk/info';
    const masked = maskTargetHost(raw, targetUrl);

    expect(masked).toBe('Loaded https://<TARGET_HOST>/v1/plans and external https://other.co.uk/info');
  });

  it('redacts BEFORE slicing to 300 chars so keys crossing the 300-char boundary never leak', () => {
    const padding = 'A'.repeat(272);
    const secretKey = 'demoSecretKey1234567890XYZ';
    const raw = `${padding} https://eth-mainnet.g.alchemy.com/v2/${secretKey} on api.staging.acme.io`;

    // Verify the key actually straddles index 300 in the raw string
    expect(raw.indexOf(secretKey)).toBeGreaterThan(295);
    expect(raw.indexOf(secretKey)).toBeLessThan(315);

    const safeDetail = buildHostMaskedDetail(raw, 'https://app.staging.acme.io', 300);
    expect(safeDetail.length).toBeLessThanOrEqual(300);
    expect(safeDetail).not.toContain('demoSecret');
    expect(safeDetail).not.toContain('SecretKey');
    expect(safeDetail).not.toContain('acme.io');
  });
});
