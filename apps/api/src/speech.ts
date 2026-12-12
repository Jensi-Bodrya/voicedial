import { AgentSpeech, AZURE_VOICES, EDGE_VOICES, PREMIUM_VOICES } from '@voice/contracts';
import type { Config } from './config.js';

export function effectiveSpeech(config: Config, value: unknown) {
  const speech = AgentSpeech.parse(value ?? {});
  if (
    speech.stack === 'workspace' &&
    config.SPEECH_PROVIDER === 'whisper' &&
    config.TTS_PROVIDER === 'edge'
  ) {
    return AgentSpeech.parse({ stack: 'whisper_edge' });
  }
  return speech;
}

// Agent saves, publishes and test calls all ask; a healthy answer holds for a minute per instance.
const cachedOptions = new WeakMap<Config, { at: number; value: SpeechOptions }>();
type SpeechOptions = Omit<Awaited<ReturnType<typeof loadSpeechOptions>>, 'reachable'>;

export async function speechOptions(config: Config): Promise<SpeechOptions> {
  const hit = cachedOptions.get(config);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const { reachable, ...value } = await loadSpeechOptions(config);
  if (reachable) cachedOptions.set(config, { at: Date.now(), value });
  else cachedOptions.delete(config);
  return value;
}

async function loadSpeechOptions(config: Config) {
  let reachable = false;
  let ready = false;
  let reason =
    'Enable free speech on the API and realtime server, then prepare the speech service.';
  let azureSpeech = { ready: false, reason: 'Configure Azure Speech on the realtime server.' };
  try {
    const result = await fetch(
      `${config.REALTIME_BASE_URL.replace(/\/$/, '')}/internal/speech-options`,
      {
        headers: { 'x-internal-token': config.INTERNAL_SERVICE_TOKEN },
        signal: AbortSignal.timeout(3000),
      },
    );
    const data = (await result.json()) as {
      ready?: boolean;
      reason?: string;
      azureSpeech?: { ready: boolean; reason: string };
    };
    reachable = result.ok;
    if (result.ok && data.azureSpeech)
      azureSpeech = {
        ready: data.azureSpeech.ready === true,
        reason: data.azureSpeech.ready ? '' : 'Configure Azure Speech on the realtime server.',
      };
    ready = Boolean(config.flags.FEATURE_FREE_SPEECH) && result.ok && data.ready === true;
    reason = ready
      ? ''
      : (data.reason ?? 'Prepare the free speech dependencies and models on the realtime server.');
  } catch {
    reason = 'The realtime server could not confirm that free speech is ready.';
  }
  return {
    freeSpeech: { enabled: Boolean(config.flags.FEATURE_FREE_SPEECH), ready, reason },
    voices: EDGE_VOICES,
    premiumVoices: PREMIUM_VOICES,
    azureVoices: AZURE_VOICES,
    azureSpeech,
    reachable,
  };
}

export async function speechSetupError(config: Config, value: unknown): Promise<string | null> {
  const speech = AgentSpeech.safeParse(value ?? {});
  if (!speech.success) return 'Choose a valid speech profile, language, voice, and speed.';
  const stack = effectiveSpeech(config, speech.data).stack;
  if (stack === 'workspace') return null;
  if (stack === 'whisper_edge' && !config.flags.FEATURE_FREE_SPEECH)
    return 'Enable free speech on the API and realtime server, then prepare the speech service.';
  const options = await speechOptions(config);
  const status = stack === 'azure' ? options.azureSpeech : options.freeSpeech;
  return status.ready ? null : status.reason;
}
