import { z } from 'zod';
import { AgentSpeech, PREMIUM_VOICES, VOICE_PREVIEW_TEXT } from '@voice/contracts';
import type { Config } from './config.js';
import { effectiveSpeech } from './speech.js';

const Request = z
  .object({ speech: AgentSpeech, text: z.string().trim().min(1).max(300).optional() })
  .strict();
// Bound per-workspace audition spend. State is process-local, not a distributed quota.
const windows = new Map<string, { start: number; count: number }>();
export async function proxyVoicePreview(config: Config, organisationId: string, input: unknown) {
  const json = (status: number, error: string) => ({
    status,
    headers: { 'Cache-Control': 'no-store' },
    body: { error },
  });
  const parsed = Request.safeParse(input);
  if (!parsed.success)
    return json(400, 'Choose a valid speech profile and sample of at most 300 characters.');
  const speech = effectiveSpeech(config, parsed.data.speech);
  if (
    speech.stack === 'workspace' &&
    !(PREMIUM_VOICES[speech.language as keyof typeof PREMIUM_VOICES] ?? []).some(
      (v) => v.id === speech.voice,
    )
  ) {
    return json(400, 'Choose a voice for the selected language.');
  }
  if (speech.stack === 'whisper_edge' && !config.flags.FEATURE_FREE_SPEECH)
    return json(503, 'Free speech is not available yet.');
  const now = Date.now();
  for (const [key, value] of windows) if (now - value.start >= 60_000) windows.delete(key);
  const window = windows.get(organisationId) ?? { start: now, count: 0 };
  if (window.count >= 20 || (!windows.has(organisationId) && windows.size >= 2000))
    return json(429, 'Wait a minute before previewing more voices.');
  window.count++;
  windows.set(organisationId, window);
  try {
    const response = await fetch(
      `${config.REALTIME_BASE_URL.replace(/\/$/, '')}/internal/voice-preview`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': config.INTERNAL_SERVICE_TOKEN,
        },
        body: JSON.stringify({
          stack: speech.stack,
          language: speech.language,
          voice: speech.voice,
          pace: speech.pace,
          text: parsed.data.text ?? VOICE_PREVIEW_TEXT[speech.language],
        }),
        signal: AbortSignal.timeout(22_000),
      },
    );
    if (!response.ok || !response.headers.get('Content-Type')?.startsWith('audio/wav'))
      return json(
        503,
        'Voice preview is unavailable. Check the speech service setup and try again.',
      );
    const audio = Buffer.from(await response.arrayBuffer());
    if (!audio.length || audio.length > 2_000_044)
      return json(503, 'Voice preview is unavailable. Please try again.');
    return {
      status: 200,
      headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
      body: audio,
    };
  } catch {
    return json(503, 'Voice preview is unavailable. Check the speech service setup and try again.');
  }
}
