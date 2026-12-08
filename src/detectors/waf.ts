import type { Page, Response } from 'playwright';
import { evaluateInPage } from '../utils/page-eval.js';

export interface WafDetectionResult {
  blocked: boolean;
  reason?: string;
}

const CHALLENGE_TITLE_RE =
  /^(Just a moment|Attention Required|Verify you are human|Security Check|Checking your browser|One more step)/i;

const CHALLENGE_SELECTORS = [
  '#challenge-running',
  '#cf-challenge-running',
  '#challenge-error-title',
  'iframe[src*="challenges.cloudflare.com/cdn-cgi/challenge-platform"]',
  'iframe[data-cf-src*="challenges.cloudflare.com/cdn-cgi/challenge-platform"]',
  'iframe[src*="hcaptcha.com"]',
  'iframe[src*="recaptcha/api2"]',
];

/**
 * Passively detects Cloudflare / Turnstile / CAPTCHA anti-bot challenge pages
 * (including HTTP 200 challenge pages). Never attempts to solve or bypass challenges.
 */
export async function detectWafChallenge(
  page: Page,
  mainResponse: Response | null,
): Promise<WafDetectionResult> {
  if (mainResponse) {
    const headers = mainResponse.headers();
    const cfMitigated = headers['cf-mitigated'] ?? '';
    if (/challenge/i.test(cfMitigated)) {
      return {
        blocked: true,
        reason: `HTTP ${mainResponse.status()} with cf-mitigated: ${cfMitigated}`,
      };
    }
  }

  try {
    const domProbe = await evaluateInPage(
      page,
      ({ selectors }) => {
        const title = (document.title ?? '').trim();
        const bodyText = (document.body?.innerText ?? '').trim();
        let matchedSelector: string | null = null;
        for (const sel of selectors) {
          if (document.querySelector(sel)) {
            matchedSelector = sel;
            break;
          }
        }
        return {
          title,
          bodyTextLength: bodyText.length,
          matchedSelector,
        };
      },
      { selectors: CHALLENGE_SELECTORS },
    );

    if (domProbe.matchedSelector) {
      return {
        blocked: true,
        reason: `WAF challenge DOM marker detected (${domProbe.matchedSelector})`,
      };
    }

    if (domProbe.bodyTextLength < 300 && CHALLENGE_TITLE_RE.test(domProbe.title)) {
      return {
        blocked: true,
        reason: `WAF challenge title detected ("${domProbe.title}")`,
      };
    }
  } catch {
    // If page crashed during evaluation, caller handles navigation/error status separately
  }

  return { blocked: false };
}
