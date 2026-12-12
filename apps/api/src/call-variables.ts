/**
 * Per-call values for a v2 agent's {{variables}}, taken from the contact and its CSV row.
 * Keys are normalised to snake_case so a "Customer Name" column fills {{customer_name}}.
 * Only variables the spec declares are ever sent to the model (see resolveCallVariables).
 */
export function variableKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'v_$1')
    .slice(0, 40);
}

// Phone numbers already live encrypted on the contact; never copy them into session config.
const PHONE_KEY = /(phone|mobile|msisdn|e164|whatsapp|contact_number)/;

export function contactVariables(input: {
  name?: string | null;
  customFields?: Record<string, unknown> | null;
  rowData?: Record<string, unknown> | null;
}): Record<string, string> {
  const values: Record<string, string> = {};
  for (const source of [input.customFields ?? {}, input.rowData ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      const normalized = variableKey(key);
      if (!normalized || PHONE_KEY.test(normalized)) continue;
      if (value === null || value === undefined || typeof value === 'object') continue;
      values[normalized] = String(value);
    }
  }
  if (input.name?.trim()) {
    values.customer_name = input.name.trim();
    values.name ??= input.name.trim();
  }
  return values;
}

/** Values a builder typed for a test call or playground session: flat strings only. */
export function testCallVariables(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return contactVariables({ customFields: raw as Record<string, unknown> });
}
