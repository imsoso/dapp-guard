const PRIVATE_SUBDOMAIN_PROVIDERS = [
  'quiknode.pro',
  'p2pify.com',
  'blastapi.io',
  'chainstacklabs.com',
] as const;

/**
 * Country-code second-level domains AND multi-tenant hosting public suffixes.
 * When a target hostname is `<tenant>.<suffix>` (3 labels, e.g. `my-app.vercel.app` or `acme.co.uk`),
 * `<tenant>.<suffix>` is preserved as the base tenant domain so unrelated `other.vercel.app` hosts
 * are NOT over-masked; 4+ labels (`api.team.vercel.app`) strip the first label to `team.vercel.app`.
 */
const TWO_PART_PUBLIC_AND_HOSTING_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'com.hk',
  'com.tw',
  'com.sg',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'ne.jp',
  'or.jp',
  'co.kr',
  'com.br',
  'co.in',
  'co.nz',
  'co.za',
  // Multi-tenant PaaS / static / edge hosting suffixes
  'vercel.app',
  'now.sh',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'trycloudflare.com',
  'netlify.app',
  'github.io',
  'gitlab.io',
  'fly.dev',
  'railway.app',
  'onrender.com',
  'web.app',
  'firebaseapp.com',
  'amplifyapp.com',
  'cloudfront.net',
  'herokuapp.com',
  'azurewebsites.net',
  'ngrok-free.app',
  'ngrok.app',
  'ngrok.io',
  'deno.dev',
  'surge.sh',
]);

const API_VERSION_OR_RPC_PREFIXES = new Set(['v1', 'v2', 'v3', 'rpc', 'api']);
const PURE_SEMANTIC_SEGMENT_RE = /^[A-Za-z-]+$/;
const AFTER_PREFIX_KEY_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{16,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_RE = /^(0x)?[a-fA-F0-9]{24,}$/;
const SENSITIVE_QUERY_NAME_RE = /(key|token|secret|auth|sig|password|jwt|access)/i;

function isHighEntropyMixedToken(value: string): boolean {
  return (
    value.length >= 22 &&
    /[A-Z]/.test(value) &&
    /[a-z]/.test(value) &&
    /\d/.test(value)
  );
}

function isSensitiveValueToken(value: string): boolean {
  return UUID_RE.test(value) || LONG_HEX_RE.test(value) || isHighEntropyMixedToken(value);
}

function redactHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  for (const provider of PRIVATE_SUBDOMAIN_PROVIDERS) {
    if (lower.endsWith(`.${provider}`)) {
      return `<REDACTED>.${provider}`;
    }
  }
  return hostname;
}

function shouldRedactPathSegment(segment: string, prevSegmentLower: string | null): boolean {
  if (!segment) return false;
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }

  // Semantic paths composed strictly of letters and hyphens are never redacted
  if (PURE_SEMANTIC_SEGMENT_RE.test(decoded)) {
    return false;
  }

  if (prevSegmentLower && API_VERSION_OR_RPC_PREFIXES.has(prevSegmentLower)) {
    if (AFTER_PREFIX_KEY_RE.test(decoded)) {
      return true;
    }
  }

  if (UUID_RE.test(decoded)) return true;
  if (LONG_HEX_RE.test(decoded)) return true;
  if (isHighEntropyMixedToken(decoded)) return true;

  return false;
}

function redactQueryString(rawSearch: string): string {
  if (!rawSearch || rawSearch === '?') return rawSearch;
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const parts = query.split('&').map((pair) => {
    if (!pair) return pair;
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) {
      return isSensitiveValueToken(pair) ? '<REDACTED>' : pair;
    }
    const rawKey = pair.slice(0, eqIndex);
    const rawVal = pair.slice(eqIndex + 1);
    let keyDecoded = rawKey;
    let valDecoded = rawVal;
    try {
      keyDecoded = decodeURIComponent(rawKey);
    } catch {
      // keep raw
    }
    try {
      valDecoded = decodeURIComponent(rawVal);
    } catch {
      // keep raw
    }

    if (
      SENSITIVE_QUERY_NAME_RE.test(keyDecoded) ||
      isSensitiveValueToken(valDecoded) ||
      (AFTER_PREFIX_KEY_RE.test(valDecoded) && /id|rpc|endpoint/i.test(keyDecoded))
    ) {
      return `${rawKey}=<REDACTED>`;
    }
    return pair;
  });
  return `?${parts.join('&')}`;
}

function redactHashFragment(rawHash: string): string {
  if (!rawHash || rawHash === '#') return rawHash;
  const body = rawHash.slice(1);
  if (body.includes('=')) {
    const redactedQueryLike = redactQueryString(`?${body}`).slice(1);
    return `#${redactedQueryLike}`;
  }
  if (isSensitiveValueToken(body)) {
    return '#<REDACTED>';
  }
  return rawHash;
}

/**
 * Redacts embedded credentials, private RPC provider subdomains, path API keys/UUIDs/long-hex/high-entropy tokens,
 * and sensitive query/hash parameters while preserving semantic paths.
 */
export function redactUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//');
  }

  const redactedHost = redactHostname(parsed.hostname);
  const hostWithBrackets =
    redactedHost.includes(':') && !redactedHost.startsWith('[')
      ? `[${redactedHost}]`
      : redactedHost;
  const portPart = parsed.port ? `:${parsed.port}` : '';

  const rawSegments = parsed.pathname.split('/');
  const outSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    const prev = i > 0 ? rawSegments[i - 1]!.toLowerCase() : null;
    if (seg === '<REDACTED>') {
      outSegments.push('<REDACTED>');
    } else if (shouldRedactPathSegment(seg, prev)) {
      outSegments.push('<REDACTED>');
    } else {
      outSegments.push(seg);
    }
  }

  const redactedPath = outSegments.join('/');
  const redactedSearch = redactQueryString(parsed.search);
  const redactedHash = redactHashFragment(parsed.hash);

  return `${parsed.protocol}//${hostWithBrackets}${portPart}${redactedPath}${redactedSearch}${redactedHash}`;
}

const URL_IN_TEXT_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;
const TRAILING_PUNCTUATION_RE = /[),.;:!?\]}]+$/;

// Scheme-less private RPC provider subdomain references (e.g. my-secret.quiknode.pro/abc123...)
const SCHEMELESS_PRIVATE_PROVIDER_RE =
  /(?<![A-Za-z0-9/:-])(?!<REDACTED>\.)(?:[a-z0-9-]+\.)+(quiknode\.pro|p2pify\.com|blastapi\.io|chainstacklabs\.com)(?::\d+)?(?:\/[^\s"'<>`]*)?/gi;

// Scheme-less host[:port]/(v1|v2|v3|rpc|api)/<rest> references (e.g. 127.0.0.1:4174/v2/demoSecretKey123456)
const SCHEMELESS_API_PATH_URL_RE =
  /(?<![A-Za-z0-9/:-])((?:[a-z0-9-]+\.)+[a-z0-9-]+|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\/(?:v1|v2|v3|rpc|api)\/[^\s"'<>`]+/gi;

// Quoted JSON/JS secret fields (e.g. "apiKey":"sk-...", 'x-api-key': '...', "password": "...")
const QUOTED_SECRET_KV_RE =
  /((?:["']?[A-Za-z0-9_.-]*?(?:api[-_]?key|secret|password|passwd|jwt|private[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|client[-_]?secret)|["']?\bx-[a-z0-9-]+-(?:key|token|secret|bypass)|["']?\b(?:token|auth)\b)["']?\s*[:=]\s*)(["'])(?!<REDACTED>\2)([^"'\r\n]{4,})\2/gi;

// Unquoted header/query/log secret assignments (e.g. x-api-key: sk_12345, apiKey=abc12345, password: secret)
const UNQUOTED_STRONG_SECRET_KV_RE =
  /(\b(?:[A-Za-z0-9_]*?(?:api[-_]?key|secret|password|passwd|jwt|private[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|client[-_]?secret)|x-[a-z0-9-]+-(?:key|token|secret|bypass))\s*[:=]\s*)(?!<REDACTED>|["'])(?!null\b|undefined\b|true\b|false\b)([^\s"',;}\])\r\n]{4,})/gi;

// Bare `token:` / `token=` unquoted assignments require >= 8 chars so short ERC-20 symbols ("token: ETH") are preserved
const UNQUOTED_GENERIC_TOKEN_KV_RE =
  /(\btoken\s*[:=]\s*)(?!<REDACTED>|["'])(?!null\b|undefined\b)([^\s"',;}\])\r\n]{8,})/gi;

function splitBalancedTrailingPunctuation(matched: string): { core: string; suffix: string } {
  const trailingMatch = matched.match(TRAILING_PUNCTUATION_RE);
  if (!trailingMatch) {
    return { core: matched, suffix: '' };
  }
  let suffix = trailingMatch[0];
  let core = matched.slice(0, matched.length - suffix.length);
  while (
    suffix.startsWith(')') &&
    (core.match(/\(/g)?.length ?? 0) > (core.match(/\)/g)?.length ?? 0)
  ) {
    core += ')';
    suffix = suffix.slice(1);
  }
  return { core, suffix };
}

function redactSchemelessUrlLike(matched: string): string {
  const { core, suffix } = splitBalancedTrailingPunctuation(matched);
  const synthetic = redactUrl(`https://${core}`);
  const stripped = synthetic.startsWith('https://')
    ? synthetic.slice('https://'.length)
    : synthetic;
  return `${stripped}${suffix}`;
}

/**
 * Redacts HTTP(S)/WS(S) URLs, scheme-less RPC/API URLs, Bearer/Basic credentials, and key-value
 * secrets (`x-api-key`, `apiKey`, `secret`, `token`, `password`, etc.) inside free-form text.
 */
export function redactText(text: string): string {
  if (!text) return text;

  let out = text.replace(URL_IN_TEXT_RE, (matched) => {
    const { core, suffix } = splitBalancedTrailingPunctuation(matched);
    return `${redactUrl(core)}${suffix}`;
  });

  // Redact embedded user:pass@ in non-standard URLs if any slipped
  out = out.replace(/((?:https?|wss?):\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1');

  // Redact scheme-less private RPC subdomains and host/v1|v2|v3|rpc|api/<key> fragments
  out = out.replace(SCHEMELESS_PRIVATE_PROVIDER_RE, redactSchemelessUrlLike);
  out = out.replace(SCHEMELESS_API_PATH_URL_RE, redactSchemelessUrlLike);

  // Redact Bearer and Basic authorization tokens
  out = out.replace(/\bBearer\s+(?!<REDACTED>)[^\s"',;)\]]+/gi, 'Bearer <REDACTED>');
  out = out.replace(/\bBasic\s+(?!<REDACTED>)[A-Za-z0-9+/=]{8,}\b/gi, 'Basic <REDACTED>');

  // Redact quoted and unquoted key-value secrets in headers, JSON logs, and stack traces
  out = out.replace(QUOTED_SECRET_KV_RE, '$1$2<REDACTED>$2');
  out = out.replace(UNQUOTED_STRONG_SECRET_KV_RE, '$1<REDACTED>');
  out = out.replace(UNQUOTED_GENERIC_TOKEN_KV_RE, '$1<REDACTED>');

  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isIpAddress(hostname: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(':') || hostname.startsWith('[')) return true;
  return false;
}

function computeMaskableBaseDomain(hostname: string): { mode: 'domain' | 'literal'; base: string } {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === 'localhost' || isIpAddress(clean)) {
    return { mode: 'literal', base: clean };
  }

  const labels = clean.split('.').filter(Boolean);
  if (labels.length < 3) {
    return { mode: 'domain', base: clean };
  }

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  const isTwoPartPublicOrHostingSuffix = TWO_PART_PUBLIC_AND_HOSTING_SUFFIXES.has(lastTwo);

  // e.g. acme.co.uk or my-dapp.vercel.app has 3 labels, where the last 2 are a public/hosting suffix ->
  // keep all 3 labels as the tenant's base domain so unrelated *.vercel.app hosts are not masked.
  if (isTwoPartPublicOrHostingSuffix && labels.length === 3) {
    return { mode: 'domain', base: clean };
  }

  // Strip the first label so sibling subdomains (app.pr-128.staging.acme.io & api.pr-128.staging.acme.io,
  // or app.team.vercel.app & api.team.vercel.app) share a common tenant base.
  return { mode: 'domain', base: labels.slice(1).join('.') };
}

/**
 * Replaces the target host, sibling subdomains, and bare hostnames (with or without protocol/port)
 * with `<TARGET_HOST>` for AI outbound allowlist safety.
 */
export function maskTargetHost(text: string, targetUrl: string): string {
  if (!text || !targetUrl) return text;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return text;
  }

  const { mode, base } = computeMaskableBaseDomain(parsed.hostname);
  if (!base) return text;

  if (mode === 'literal') {
    const escapedHost = escapeRegex(base);
    if (parsed.port) {
      const withTargetPortRe = new RegExp(
        `(?<![A-Za-z0-9-])(?:[a-z0-9-]+\\.)*\\[?${escapedHost}\\]?:${escapeRegex(parsed.port)}(?!\\d)`,
        'gi',
      );
      const bareHostNoPortRe = new RegExp(
        `(?<![A-Za-z0-9.:-])(?:[a-z0-9-]+\\.)*\\[?${escapedHost}\\]?(?!:\\d)(?!\\.[A-Za-z0-9]|[A-Za-z0-9-])`,
        'gi',
      );
      return text
        .replace(withTargetPortRe, '<TARGET_HOST>')
        .replace(bareHostNoPortRe, '<TARGET_HOST>');
    }
    const literalRe = new RegExp(
      `(?<![A-Za-z0-9.:-])(?:[a-z0-9-]+\\.)*\\[?${escapedHost}\\]?(?::\\d+)?(?!\\.[A-Za-z0-9]|[A-Za-z0-9-])`,
      'gi',
    );
    return text.replace(literalRe, '<TARGET_HOST>');
  }

  const escapedBase = escapeRegex(base);
  const domainRe = new RegExp(
    `(?<![A-Za-z0-9-])(?:[a-z0-9-]+\\.)*${escapedBase}(?::\\d+)?(?!\\.[A-Za-z0-9]|[A-Za-z0-9-])`,
    'gi',
  );
  return text.replace(domainRe, '<TARGET_HOST>');
}

/**
 * Enforces the mandatory pipeline order:
 * 1) redactText(raw)
 * 2) maskTargetHost(..., targetUrl)
 * 3) slice(0, maxLength)
 * Never truncates before redacting so keys crossing the 300-char boundary cannot evade regexes.
 */
export function buildHostMaskedDetail(raw: string, targetUrl: string, maxLength = 300): string {
  const redacted = redactText(raw);
  const hostMasked = maskTargetHost(redacted, targetUrl);
  return hostMasked.slice(0, maxLength);
}
