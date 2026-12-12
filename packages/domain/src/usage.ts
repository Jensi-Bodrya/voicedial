export type UsageCategory =
  | 'telephony_seconds'
  | 'stt_seconds'
  | 'tts_characters'
  | 'tts_audio_seconds'
  | 'llm_input_tokens'
  | 'llm_output_tokens'
  | 'storage_bytes'
  | 'reviewer_minutes';

export interface UsageLine {
  category: UsageCategory;
  quantity: number;
  unitPrice: number;
  currency: string;
}

export function lineCost(line: UsageLine): number {
  return roundMoney(line.quantity * line.unitPrice);
}

export function sumCost(lines: UsageLine[]): number {
  return roundMoney(lines.reduce((acc, l) => acc + lineCost(l), 0));
}

export function roundMoney(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export const DEFAULT_UNIT_PRICES: Record<UsageCategory, { unitPrice: number; currency: string }> = {
  telephony_seconds: { unitPrice: 0.012, currency: 'INR' },
  stt_seconds: { unitPrice: 0.008, currency: 'INR' },
  tts_characters: { unitPrice: 0.0004, currency: 'INR' },
  tts_audio_seconds: { unitPrice: 0.01, currency: 'INR' },
  llm_input_tokens: { unitPrice: 0.00002, currency: 'INR' },
  llm_output_tokens: { unitPrice: 0.00008, currency: 'INR' },
  storage_bytes: { unitPrice: 0.000000002, currency: 'INR' },
  reviewer_minutes: { unitPrice: 8, currency: 'INR' },
};
