const PRIVATE_SUBDOMAIN_PROVIDERS = [
  'quiknode.pro',
  'p2pify.com',
  'blastapi.io',
  'chainstacklabs.com',
] as const;

const TWO_PART_PUBLIC_SUFFIXES = new Set([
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

/**
 * Redacts all HTTP(S)/WS(S) URLs, Bearer tokens, and Basic auth credentials inside free-form text,
 * stack traces, and console output.
 */
export function redactText(text: string): string {
  if (!text) return text;

  let out = text.replace(URL_IN_TEXT_RE, (matched) => {
    const trailingMatch = matched.match(TRAILING_PUNCTUATION_RE);
    if (!trailingMatch) {
      return redactUrl(matched);
    }
    let suffix = trailingMatch[0];
    let candidate = matched.slice(0, matched.length - suffix.length);
    // Keep balanced closing parens if URL itself contains an open paren
    while (suffix.startsWith(')') && (candidate.match(/\(/g)?.length ?? 0) > (candidate.match(/\)/g)?.length ?? 0)) {
      candidate += ')';
      suffix = suffix.slice(1);
    }
    return `${redactUrl(candidate)}${suffix}`;
  });

  // Redact embedded user:pass@ in non-standard URLs if any slipped
  out = out.replace(/((?:https?|wss?):\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1');

  // Redact Bearer and Basic authorization tokens
  out = out.replace(/\bBearer\s+(?!<REDACTED>)[^\s"',;)\]]+/gi, 'Bearer <REDACTED>');
  out = out.replace(/\bBasic\s+(?!<REDACTED>)[A-Za-z0-9+/=]{8,}\b/gi, 'Basic <REDACTED>');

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
  const isTwoPartPublicSuffix = TWO_PART_PUBLIC_SUFFIXES.has(lastTwo);

  // e.g. acme.co.uk has 3 labels, but co.uk is a public suffix -> treat acme.co.uk as 2nd-level registered domain
  if (isTwoPartPublicSuffix && labels.length === 3) {
    return { mode: 'domain', base: clean };
  }

  // Strip the first label so sibling subdomains (app.pr-128.staging.acme.io & api.pr-128.staging.acme.io) share base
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
