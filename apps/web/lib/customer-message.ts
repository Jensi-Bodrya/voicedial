/** Presentation boundary for integration errors, never for transcripts or user text. */
export function customerMessage(
  value: unknown,
  fallback = 'The voice service is temporarily unavailable. Please try again.',
) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  if (
    /exotel|exophone|plivo|telnyx|telynx|sarvam|deepseek|livekit|voicestudio|whisper|microsoft|openai|gemini|railway|[A-Z_]+_(?:API_KEY|AUTH_TOKEN|SECRET|URL)/i.test(
      value,
    )
  )
    return fallback;
  return value;
}

// Failed calls store `<provider>_request_failed:<status>[:<code>:<title>]`; show the title without provider names.
export function callFailureMessage(reason: unknown) {
  if (typeof reason !== 'string') return 'Call failed';
  const match = /_request_failed:\d{3}:([^:]*):(.+)$/.exec(reason);
  const title = match?.[2]?.replace(/telnyx|telynx|plivo|exotel/gi, 'provider').trim();
  if (!title) return 'Call failed';
  return match![1] ? `${title} (code ${match![1]})` : title;
}
