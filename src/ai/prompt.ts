import { z } from 'zod';
import type { AiSafePayload, Language } from '../types.js';

export const AiStructuredOutputSchema = z.object({
  executiveSummary: z.string().min(1),
  topFixes: z
    .array(
      z.object({
        relatedIssueIds: z.array(z.string()).default([]),
        rootCause: z.string().min(1),
        suggestedFix: z.string().min(1),
      }),
    )
    .default([]),
});

export type AiStructuredOutput = z.infer<typeof AiStructuredOutputSchema>;

export function buildSystemPrompt(lang: Language): string {
  const languageDirective =
    lang === 'zh'
      ? 'Respond strictly in Simplified Chinese (简体中文).'
      : 'Respond strictly in English.';

  return [
    'You are PreFlight AI, a senior Web3 DApp and SaaS pre-launch reliability engineer.',
    languageDirective,
    'Analyze the redacted pre-launch inspection payload and return ONLY valid JSON matching this schema:',
    '{"executiveSummary": "1-2 concise sentences summarizing release blockers and impact", "topFixes": [{"relatedIssueIds": ["ISS-01"], "rootCause": "concise technical root cause", "suggestedFix": "actionable code/config fix"}]}',
    'Limit topFixes to at most 4 highest-impact root-cause groups. Never invent issue IDs not present in the payload.',
  ].join('\n');
}

export function buildUserPrompt(payload: AiSafePayload): string {
  return JSON.stringify(payload);
}

export function parseAiStructuredOutput(rawContent: string): AiStructuredOutput {
  const trimmed = rawContent.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(unfenced);
  } catch {
    // Fallback: extract outermost JSON object if model wrapped commentary around JSON
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsedJson = JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
    } else {
      throw new Error('AI response did not contain valid JSON');
    }
  }

  return AiStructuredOutputSchema.parse(parsedJson);
}
