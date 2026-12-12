import type { ExtractionFieldResult, GoalField, GoalSchema, ReviewReason } from '@voice/contracts';
import { normalizeSpokenText } from './confirmation.js';
import { validateFieldValue } from './field-validation.js';

export interface EvidenceTurn {
  id: string;
  speaker: string;
  text: string;
  startMs?: number | null;
  endMs?: number | null;
}

export interface LiveFieldValue {
  value: unknown;
  confirmed: boolean;
  confidence?: number;
}

export interface ReviewFlag {
  fieldId: string;
  reason: ReviewReason;
}

/** Find the caller turn that actually contains the quoted words; null when the quote is not in the transcript. */
export function locateQuote(quote: string | undefined, turns: EvidenceTurn[]): EvidenceTurn | null {
  const needle = normalizeSpokenText(quote ?? '');
  if (!needle) return null;
  return turns.find((t) => t.speaker === 'caller' && normalizeSpokenText(t.text).includes(needle)) ?? null;
}

/** Map persisted live dialogue state (`DialogueState.fieldStates`) to merge input. */
export function liveValuesFromDialogueState(state: unknown): Record<string, LiveFieldValue> {
  const fieldStates = (state as { fieldStates?: Record<string, { status?: string; value?: unknown; confidence?: number }> } | null)
    ?.fieldStates;
  const live: Record<string, LiveFieldValue> = {};
  for (const [id, fs] of Object.entries(fieldStates ?? {})) {
    if (fs?.value === undefined) continue;
    live[id] = { value: fs.value, confirmed: fs.status === 'CONFIRMED', confidence: fs.confidence };
  }
  return live;
}

function normalizedValue(field: GoalField, value: unknown): unknown {
  const validated = validateFieldValue(field, value);
  return validated.ok ? validated.value : value;
}

function sameValue(field: GoalField, a: unknown, b: unknown): boolean {
  return JSON.stringify(normalizedValue(field, a)) === JSON.stringify(normalizedValue(field, b));
}

/**
 * Combine post-call extraction with what the caller confirmed live. Every extracted value must be
 * backed by a quote found in a caller turn (or by a live confirmation); anything else goes to review
 * with a per-field reason.
 */
export function mergeExtraction(input: {
  schema: GoalSchema;
  live: Record<string, LiveFieldValue>;
  extracted: ExtractionFieldResult[];
  turns: EvidenceTurn[];
  confidenceThreshold?: number;
}): {
  accepted: ExtractionFieldResult[];
  reviewFields: ReviewFlag[];
  evidenceByField: Record<string, EvidenceTurn>;
} {
  const threshold = input.confidenceThreshold ?? 0.7;
  const reviewFields: ReviewFlag[] = [];
  const accepted: ExtractionFieldResult[] = [];
  const evidenceByField: Record<string, EvidenceTurn> = {};

  for (const field of input.schema.fields) {
    const ext = input.extracted.find((e) => e.field_id === field.id);
    const live = input.live[field.id];

    if (!ext) {
      if (live?.confirmed) {
        accepted.push({
          field_id: field.id,
          value: normalizedValue(field, live.value),
          confidence: live.confidence ?? 1,
          status: 'confirmed',
          supporting_turn_ids: [],
          contradicts_live_capture: false,
        });
      } else if (field.required) {
        reviewFields.push({ fieldId: field.id, reason: 'MISSING_EVIDENCE' });
      }
      continue;
    }

    if (ext.status === 'skipped' || ext.status === 'unanswerable') {
      accepted.push(ext);
      continue;
    }

    const evidence = locateQuote(ext.verbatim_quote, input.turns);
    if (evidence) evidenceByField[field.id] = evidence;
    const validated = validateFieldValue(field, ext.value);
    const base: ExtractionFieldResult = {
      ...ext,
      value: validated.ok ? validated.value : ext.value,
      supporting_turn_ids: evidence ? [evidence.id] : [],
    };
    const flag = (reason: ReviewReason, extra: Partial<ExtractionFieldResult> = {}) => {
      reviewFields.push({ fieldId: field.id, reason });
      accepted.push({ ...base, ...extra, status: 'needs_review' });
    };

    if (live?.confirmed && !sameValue(field, live.value, ext.value)) {
      flag('CRITICAL_VALUE_CONTRADICTION', { contradicts_live_capture: true });
    } else if (live?.confirmed) {
      // The caller confirmed this exact value on the call; that is stronger evidence than any quote.
      accepted.push({ ...base, status: 'confirmed', confidence: Math.max(base.confidence, live.confidence ?? 0) });
    } else if (!evidence) {
      flag('MISSING_EVIDENCE');
    } else if (!validated.ok || ext.confidence < threshold || ext.status === 'needs_review') {
      flag('LOW_EXTRACTION_CONFIDENCE');
    } else {
      accepted.push(base);
    }
  }
  return { accepted, reviewFields, evidenceByField };
}

const REVIEW_PRIORITY: Partial<Record<ReviewReason, number>> = {
  CRITICAL_VALUE_CONTRADICTION: 90,
  MISSING_EVIDENCE: 80,
  LOW_EXTRACTION_CONFIDENCE: 70,
};

/** Headline reason and queue priority for a review task covering several flagged fields. */
export function summarizeReviewFlags(flags: ReviewFlag[]): { reason: ReviewReason; priority: number } | null {
  let best: { reason: ReviewReason; priority: number } | null = null;
  for (const flag of flags) {
    const priority = REVIEW_PRIORITY[flag.reason] ?? 50;
    if (!best || priority > best.priority) best = { reason: flag.reason, priority };
  }
  return best;
}
