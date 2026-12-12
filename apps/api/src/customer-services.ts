import type { Config } from './config.js';
import type { ProviderProbe } from './provider-probe.js';
export function customerServiceStatus(config: Config) {
  const india =
    config.TELEPHONY_PROVIDER === 'exotel'
      ? Boolean(config.EXOTEL_ACCOUNT_SID && config.EXOTEL_API_KEY && config.EXOTEL_API_TOKEN)
      : ['plivo', 'auto'].includes(config.TELEPHONY_PROVIDER) &&
        Boolean(config.PLIVO_AUTH_ID && config.PLIVO_AUTH_TOKEN);
  const international =
    ['telnyx', 'auto'].includes(config.TELEPHONY_PROVIDER) &&
    Boolean(config.TELNYX_API_KEY && config.TELNYX_CONNECTION_ID);
  return {
    internationalEnabled: ['telnyx', 'auto'].includes(config.TELEPHONY_PROVIDER),
    services: [
      { name: 'Indian calling', configured: india },
      { name: 'International calling', configured: international },
      { name: 'Conversation service', configured: Boolean(config.LLM_API_KEY) },
      {
        name: 'Speech service',
        configured: Boolean(config.SARVAM_API_KEY) || config.flags.FEATURE_FREE_SPEECH === true,
      },
      { name: 'Live audio', configured: Boolean(config.REALTIME_PUBLIC_WSS_URL) },
    ],
  };
}
export function customerServiceProbes(result: { ok: boolean; probes: ProviderProbe[] }) {
  const labels: Record<string, string> = {
    exotel: 'Indian calling',
    plivo: 'Indian calling',
    telnyx: 'International calling',
    sarvam: 'Speech service',
    llm: 'Conversation service',
    livekit: 'Live audio',
  };
  return {
    ok: result.ok,
    probes: result.probes.map((probe) => ({
      name: labels[probe.name] || 'Voice service',
      ok: probe.ok,
      detail: probe.ok ? 'Connected' : 'Connection unavailable',
    })),
  };
}
