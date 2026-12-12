import type { Config } from './config.js';
import { probeLiveKitCloud } from './livekit-playground.js';
import { completeJson, isLiveLlm } from './providers/llm.js';
import { ExotelTelephony } from './providers/exotel.js';
import { TelnyxTelephony } from './providers/telnyx.js';
import { PlivoTelephony } from './providers/plivo.js';

export type ProviderProbe = {
  name: string;
  ok: boolean;
  detail: string;
};

export async function probeLiveProviders(config: Config): Promise<{ ok: boolean; probes: ProviderProbe[] }> {
  const probes: ProviderProbe[] = [];
  probes.push(await probeLlm(config));
  probes.push(await probeSarvam(config));
  if (config.TELEPHONY_PROVIDER === 'exotel') probes.push(await probeExotel(config));
  if (['plivo', 'auto'].includes(config.TELEPHONY_PROVIDER)) {
    try {
      if (!config.PLIVO_AUTH_ID || !config.PLIVO_AUTH_TOKEN) throw new Error('Plivo credentials missing');
      probes.push({ name: 'plivo', ...await new PlivoTelephony(config).pingAccount() });
    } catch (err) {
      probes.push({ name: 'plivo', ok: false, detail: (err as Error).message.slice(0, 180) });
    }
  }
  if (['telnyx', 'auto'].includes(config.TELEPHONY_PROVIDER)) {
    try {
      const ping = await new TelnyxTelephony(config).pingAccount();
      probes.push({ name: 'telnyx', ...ping });
    } catch (err) {
      probes.push({ name: 'telnyx', ok: false, detail: (err as Error).message.slice(0, 180) });
    }
  }
  probes.push(await probeLiveKit(config));
  return { ok: probes.every((p) => p.ok), probes };
}

async function probeLlm(config: Config): Promise<ProviderProbe> {
  if (!isLiveLlm(config)) {
    return { name: 'llm', ok: false, detail: `${config.LLM_PROVIDER} key missing` };
  }
  try {
    const parsed = await completeJson(config, 'Return {"speech_text":"ok","proposed_field_updates":[]}', 8000);
    const speech = (parsed as { speech_text?: string }).speech_text;
    return { name: 'llm', ok: Boolean(speech), detail: `${config.LLM_PROVIDER}:${config.LLM_MODEL}` };
  } catch (err) {
    return { name: 'llm', ok: false, detail: (err as Error).message.slice(0, 180) };
  }
}

async function probeSarvam(config: Config): Promise<ProviderProbe> {
  if (!config.SARVAM_API_KEY) {
    return { name: 'sarvam', ok: false, detail: 'SARVAM_API_KEY missing' };
  }
  try {
    const res = await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': config.SARVAM_API_KEY,
      },
      body: JSON.stringify({
        text: 'Namaste.',
        target_language_code: 'hi-IN',
        model: config.SARVAM_TTS_MODEL || 'bulbul:v3',
        speaker: config.SARVAM_TTS_SPEAKER || 'priya',
        speech_sample_rate: 8000,
        output_audio_codec: 'linear16',
      }),
    });
    const text = await res.text();
    if (!res.ok) return { name: 'sarvam', ok: false, detail: text.slice(0, 160) };
    const json = JSON.parse(text) as { audios?: string[] };
    return { name: 'sarvam', ok: Boolean(json.audios?.[0]), detail: config.SARVAM_TTS_MODEL };
  } catch (err) {
    return { name: 'sarvam', ok: false, detail: (err as Error).message.slice(0, 180) };
  }
}

async function probeLiveKit(config: Config): Promise<ProviderProbe> {
  const probe = await probeLiveKitCloud(config);
  return { name: 'livekit', ok: probe.ok, detail: probe.detail };
}

async function probeExotel(config: Config): Promise<ProviderProbe> {
  if (!config.EXOTEL_ACCOUNT_SID) {
    return { name: 'exotel', ok: false, detail: 'EXOTEL_ACCOUNT_SID missing' };
  }
  try {
    const tel = new ExotelTelephony(config);
    const ping = await tel.pingAccount();
    return { name: 'exotel', ok: ping.ok, detail: ping.detail };
  } catch (err) {
    return { name: 'exotel', ok: false, detail: (err as Error).message.slice(0, 180) };
  }
}
