import type { GoalField, GoalSchema } from '@voice/contracts';

const CONFIDENCE_THRESHOLD = 0.75;

export function validateFieldValue(
  field: GoalField,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') {
    return { ok: false, error: 'empty' };
  }
  switch (field.type) {
    case 'rating': {
      const n = Number(value);
      const min = Number(field.constraints?.min ?? 1);
      const max = Number(field.constraints?.max ?? 5);
      if (!Number.isInteger(n) || n < min || n > max) {
        return { ok: false, error: `rating must be an integer ${min}-${max}` };
      }
      return { ok: true, value: n };
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value };
      if (typeof value === 'string') {
        const v = value.toLowerCase().trim();
        if (['yes', 'haan', 'ha', 'true', 'resolved', 'ji', 'हाँ', 'हां', 'जी', 'हा', 'હા'].includes(v)) {
          return { ok: true, value: true };
        }
        if (['no', 'nahi', 'false', 'unresolved', 'नहीं', 'ना', 'નહીં', 'ના'].includes(v)) {
          return { ok: true, value: false };
        }
      }
      return { ok: false, error: 'boolean expected' };
    }
    case 'number': {
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: 'number expected' };
      return { ok: true, value: n };
    }
    case 'single_choice': {
      if (typeof value !== 'string') return { ok: false, error: 'choice expected' };
      if (field.options && !field.options.includes(value)) {
        return { ok: false, error: 'not an allowed option' };
      }
      return { ok: true, value };
    }
    case 'multiple_choice': {
      if (!Array.isArray(value)) return { ok: false, error: 'array expected' };
      return { ok: true, value };
    }
    case 'date':
    case 'short_text':
    case 'free_text':
    case 'callback_preference':
      return { ok: true, value: String(value).slice(0, 2000) };
    default:
      return { ok: false, error: 'unsupported field type' };
  }
}

export function isGoalComplete(schema: GoalSchema, fieldStates: Record<string, { status: string }>) {
  return schema.fields
    .filter((f) => f.required)
    .every((f) => {
      const s = fieldStates[f.id]?.status;
      return s === 'CONFIRMED' || s === 'SKIPPED' || s === 'CAPTURED';
    });
}

export function needsConfirmation(
  field: GoalField,
  confidence: number,
  alreadyConfirmed: boolean,
): boolean {
  if (alreadyConfirmed) return false;
  if (field.confirmation === 'always') return true;
  if (field.confirmation === 'never') return false;
  return confidence < CONFIDENCE_THRESHOLD;
}

export function nextPendingField(
  schema: GoalSchema,
  fieldStates: Record<string, { status: string; attempts?: number }>,
): GoalField | undefined {
  return schema.fields.find((f) => {
    const s = fieldStates[f.id];
    const status = s?.status ?? 'PENDING';
    const attempts = s?.attempts ?? 0;
    if (['CONFIRMED', 'SKIPPED', 'UNANSWERABLE'].includes(status)) return false;
    if (status === 'CAPTURED' && f.confirmation === 'never') return false;
    if (attempts >= f.max_attempts) return false;
    return true;
  });
}
