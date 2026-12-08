import OpenAI from 'openai';
import type { TargetInspectionArtifacts } from '../core/runner.js';
import type { AiDiagnosis, AiSafePayload, TargetReport } from '../types.js';
import { buildHostMaskedDetail } from '../utils/redact.js';
import { buildSystemPrompt, buildUserPrompt, parseAiStructuredOutput } from './prompt.js';

export interface AiClientConfig {
  enabled: boolean;
  vision: boolean;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number; // default 5500ms (strictly inside 6.0s AI budget)
  fetchFn?: typeof fetch;
}

/**
 * Constructs the strict allowlist AiSafePayload following the mandatory order:
 * redactText(raw) -> maskTargetHost(..., rawTargetUrl) -> slice(0, 300)
 */
export function buildAiSafePayload(
  report: TargetReport,
  rawTargetUrl: string,
): AiSafePayload {
  return {
    targetType: report.type,
    lang: report.lang,
    verdict: report.verdict,
    score: report.score,
    counts: { ...report.counts },
    issues: report.issues.map((iss) => ({
      id: iss.id,
      severity: iss.severity,
      category: iss.category,
      viewport: iss.viewport,
      occurrences: iss.occurrences,
      title: buildHostMaskedDetail(iss.title, rawTargetUrl, 200),
      hostMaskedDetail: buildHostMaskedDetail(iss.redactedDetail, rawTargetUrl, 300),
      ...(iss.evidence?.selector
        ? { selector: buildHostMaskedDetail(iss.evidence.selector, rawTargetUrl, 120) }
        : {}),
    })),
  };
}

export function resolveAiConfigFromEnv(
  cliFlags: {
    ai?: boolean; // true = --ai, false = --no-ai, undefined = auto
    aiVision?: boolean;
    model?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): AiClientConfig {
  const apiKey = env.PREFLIGHT_AI_API_KEY || env.OPENAI_API_KEY;
  const baseUrl = env.PREFLIGHT_AI_BASE_URL || env.OPENAI_BASE_URL;
  const model = cliFlags.model || env.PREFLIGHT_AI_MODEL;
  const vision = Boolean(cliFlags.aiVision);

  let enabled: boolean;
  if (cliFlags.ai === false) {
    enabled = false;
  } else if (vision || cliFlags.ai === true) {
    enabled = true;
  } else {
    enabled = Boolean(apiKey);
  }

  return {
    enabled,
    vision,
    apiKey,
    baseUrl,
    model,
    timeoutMs: 5500,
  };
}

/**
 * Runs AI diagnosis within an independent 5.5s AbortController budget.
 * Never throws: degrades gracefully to `degraded_timeout_or_error` or `skipped` so deterministic reports always persist.
 */
export async function generateAiDiagnosis(
  report: TargetReport,
  rawTargetUrl: string,
  artifacts: TargetInspectionArtifacts,
  config: AiClientConfig,
): Promise<AiDiagnosis> {
  if (!config.enabled || !config.apiKey || !config.model) {
    return {
      enabled: false,
      visionIncluded: false,
      status: 'skipped',
      model: config.model,
      topFixes: [],
    };
  }

  const safePayload = buildAiSafePayload(report, rawTargetUrl);
  const timeoutMs = config.timeoutMs ?? 5500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      maxRetries: 0,
      fetch: config.fetchFn as NonNullable<ConstructorParameters<typeof OpenAI>[0]>['fetch'],
    });

    type ContentPart =
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail: 'low' } };

    const userParts: ContentPart[] = [
      { type: 'text', text: buildUserPrompt(safePayload) },
    ];

    let attachedImages = 0;
    if (config.vision) {
      for (const [vpName, snap] of Object.entries(report.viewports)) {
        if (snap.status !== 'ok') continue;
        const buf =
          artifacts.screenshotsByViewport[vpName]?.annotatedJpeg ??
          artifacts.screenshotsByViewport[vpName]?.cleanJpeg;
        if (buf) {
          userParts.push({
            type: 'image_url',
            image_url: {
              url: `data:image/jpeg;base64,${buf.toString('base64')}`,
              detail: 'low',
            },
          });
          attachedImages++;
        }
      }
    }

    const completion = await client.chat.completions.create(
      {
        model: config.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: buildSystemPrompt(report.lang) },
          {
            role: 'user',
            content: config.vision && attachedImages > 0 ? userParts : buildUserPrompt(safePayload),
          },
        ],
      },
      { signal: controller.signal },
    );

    const rawText = completion.choices[0]?.message?.content ?? '';
    const structured = parseAiStructuredOutput(rawText);

    return {
      enabled: true,
      visionIncluded: config.vision && attachedImages > 0,
      status: 'ok',
      model: config.model,
      executiveSummary: structured.executiveSummary,
      topFixes: structured.topFixes,
    };
  } catch {
    return {
      enabled: true,
      visionIncluded: config.vision,
      status: 'degraded_timeout_or_error',
      model: config.model,
      topFixes: [],
    };
  } finally {
    clearTimeout(timer);
  }
}
