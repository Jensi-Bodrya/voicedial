import { z } from 'zod';

const Env = z.object({
  APP_ENV: z.string().default('local'),
  APP_BASE_URL: z.string().default('http://localhost:3000'),
  API_PUBLIC_BASE_URL: z.string().default(''),
  CLERK_SECRET_KEY: z.string().default(''),
  // Optional PEM public key: verifies session tokens without fetching Clerk's keys on a cold start.
  CLERK_JWT_KEY: z.string().default(''),
  CLERK_PUBLISHABLE_KEY: z.string().default(''),
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().default(''),
  PLATFORM_ADMIN_EMAIL: z.string().trim().toLowerCase().default('mitulxkaushal@gmail.com'),
  API_PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string(),
  AUTH_SECRET: z.string().min(8),
  ENCRYPTION_MASTER_KEY: z.string().min(16),
  PHONE_HMAC_KEY: z.string().min(8),
  INTERNAL_SERVICE_TOKEN: z.string().min(8),
  MAX_CONCURRENT_CALLS: z.coerce.number().default(2),
  MAX_CALL_DURATION_SECONDS: z.coerce.number().int().positive().max(14400).default(300),
  FEATURE_HR_TEMPLATE: z.string().default('false'),
  FEATURE_INBOUND_RECEPTIONIST: z.string().default('false'),
  FEATURE_VOICESTUDIO_LIVE: z.string().default('false'),
  FEATURE_NATIVE_STS: z.string().default('false'),
  FEATURE_FREE_SPEECH: z.string().default('false'),
  FEATURE_DOCUMENT_KB: z.string().default('false'),
  ALLOW_FAKE_PROVIDERS: z.string().default('false'),
  TELEPHONY_PROVIDER: z.string().default('exotel'),
  PLIVO_AUTH_ID: z.string().default(''),
  PLIVO_AUTH_TOKEN: z.string().default(''),
  PLIVO_FROM_NUMBER: z.string().default(''),
  PLIVO_MEDIA_WSS_URL: z.string().default(''),
  PLIVO_INBOUND_AGENT_ID: z.string().default(''),
  LLM_PROVIDER: z.string().default('deepseek'),
  LLM_API_KEY: z.string().optional().default(''),
  LLM_MODEL: z.string().default('deepseek-v4-pro'),
  LLM_BASE_URL: z.string().optional().default(''),
  LLM_TIMEOUT_MS: z.coerce.number().default(2000),
  SPEECH_PROVIDER: z.string().default('sarvam'),
  TTS_PROVIDER: z.string().default('sarvam'),
  // Estimated INR provider cost per character; set from your Azure region/rate and exchange rate.
  AZURE_TTS_UNIT_PRICE_INR: z.coerce.number().finite().nonnegative().default(0.0013),
  SARVAM_API_KEY: z.string().optional().default(''),
  SARVAM_STT_MODEL: z.string().default('saaras:v4'),
  SARVAM_TTS_MODEL: z.string().default('bulbul:v4-flash'),
  SARVAM_TTS_SPEAKER: z.string().default('simran_en_customer'),
  REALTIME_BASE_URL: z.string().default('http://localhost:8088'),
  REALTIME_PUBLIC_WSS_URL: z.string().optional().default(''),
  TELNYX_API_KEY: z.string().default(''),
  TELNYX_CONNECTION_ID: z.string().default(''),
  TELNYX_PUBLIC_KEY: z.string().default(''),
  TELNYX_FROM_NUMBER: z.string().default(''),
  TELNYX_MEDIA_WSS_URL: z.string().default(''),
  EXOTEL_ACCOUNT_SID: z.string().optional().default(''),
  EXOTEL_API_KEY: z.string().optional().default(''),
  EXOTEL_API_TOKEN: z.string().optional().default(''),
  EXOTEL_SUBDOMAIN: z.string().default('api.in.exotel.com'),
  EXOTEL_CALL_FLOW_ID: z.string().optional().default(''),
  EXOTEL_FROM_NUMBER: z.string().optional().default(''),
  EXOTEL_MEDIA_CONNECTION_SECRET: z.string().optional().default(''),
  LIVEKIT_URL: z.string().optional().default(''),
  LIVEKIT_API_KEY: z.string().optional().default(''),
  LIVEKIT_API_SECRET: z.string().optional().default(''),
  LIVEKIT_AGENT_NAME: z.string().optional().default('voice-native-experiment'),
  TEST_CALLEE_ALLOWLIST: z.string().optional().default(''),
  OBJECT_STORAGE_BUCKET: z.string().default('voice-evidence'),
  // Dodo Payments credit checkout. One one-time product per currency, each priced at one
  // credit pack (CREDITS_PER_PACK credits); the checkout quantity is the number of packs.
  DODO_PAYMENTS_API_KEY: z.string().default(''),
  DODO_PAYMENTS_WEBHOOK_KEY: z.string().default(''),
  DODO_PAYMENTS_ENVIRONMENT: z.enum(['test_mode', 'live_mode']).default('test_mode'),
  DODO_CREDITS_PRODUCT_INR: z.string().default(''),
  DODO_CREDITS_PRODUCT_USD: z.string().default(''),
  // Price of one 100-credit pack in minor units; must match the Dodo product price.
  CREDIT_PACK_PRICE_INR_PAISE: z.coerce.number().int().positive().default(10000),
  CREDIT_PACK_PRICE_USD_CENTS: z.coerce.number().int().positive().default(100),
  // Credits a brand-new workspace starts with, so it can try a call before paying. Off by default.
  SIGNUP_TRIAL_CREDITS: z.coerce.number().int().min(0).max(1000).default(0),
});

export type Config = z.infer<typeof Env> & {
  flags: Record<string, boolean>;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.parse(env);
  return {
    ...parsed,
    flags: {
      FEATURE_HR_TEMPLATE: parsed.FEATURE_HR_TEMPLATE === 'true',
      FEATURE_INBOUND_RECEPTIONIST: parsed.FEATURE_INBOUND_RECEPTIONIST === 'true',
      FEATURE_VOICESTUDIO_LIVE: parsed.FEATURE_VOICESTUDIO_LIVE === 'true',
      FEATURE_NATIVE_STS: parsed.FEATURE_NATIVE_STS === 'true',
      FEATURE_FREE_SPEECH: parsed.FEATURE_FREE_SPEECH === 'true',
      FEATURE_DOCUMENT_KB: parsed.FEATURE_DOCUMENT_KB === 'true',
    },
  };
}

export function allowsFakeProviders(config: Config): boolean {
  return config.APP_ENV === 'test' || config.ALLOW_FAKE_PROVIDERS === 'true';
}

export function liveProviderGaps(config: Config): string[] {
  const missing: string[] = [];
  if (config.TELEPHONY_PROVIDER === 'exotel') {
    if (!config.EXOTEL_ACCOUNT_SID) missing.push('EXOTEL_ACCOUNT_SID');
    if (!config.EXOTEL_API_KEY) missing.push('EXOTEL_API_KEY');
    if (!config.EXOTEL_API_TOKEN) missing.push('EXOTEL_API_TOKEN');
    if (!config.EXOTEL_CALL_FLOW_ID) missing.push('EXOTEL_CALL_FLOW_ID');
  }
  if (['plivo', 'auto'].includes(config.TELEPHONY_PROVIDER)) {
    for (const key of ['PLIVO_AUTH_ID', 'PLIVO_AUTH_TOKEN'] as const) {
      if (!config[key]) missing.push(key);
    }
    if (!config.PLIVO_MEDIA_WSS_URL && !config.REALTIME_PUBLIC_WSS_URL) missing.push('PLIVO_MEDIA_WSS_URL');
  }
  if (['telnyx', 'auto'].includes(config.TELEPHONY_PROVIDER)) {
    for (const key of ['TELNYX_API_KEY', 'TELNYX_CONNECTION_ID', 'TELNYX_PUBLIC_KEY', 'TELNYX_MEDIA_WSS_URL'] as const) {
      if (!config[key]) missing.push(key);
    }
  }
  if (!['plivo', 'exotel', 'telnyx', 'auto'].includes(config.TELEPHONY_PROVIDER)) {
    missing.push('TELEPHONY_PROVIDER must be plivo, exotel, telnyx, or auto');
  }
  if (config.LLM_PROVIDER === 'fake' || !config.LLM_API_KEY) missing.push('LLM_API_KEY / LLM_PROVIDER');
  const localSpeech = config.SPEECH_PROVIDER === 'whisper' && config.flags.FEATURE_FREE_SPEECH;
  if (!localSpeech && (config.SPEECH_PROVIDER !== 'sarvam' || !config.SARVAM_API_KEY)) missing.push('SARVAM_API_KEY / SPEECH_PROVIDER');
  const ttsOk =
    (config.TTS_PROVIDER === 'edge' && config.flags.FEATURE_FREE_SPEECH) ||
    config.TTS_PROVIDER === 'sarvam' || config.TTS_PROVIDER === 'azure' ||
    (config.TTS_PROVIDER === 'voicestudio' && config.flags.FEATURE_VOICESTUDIO_LIVE);
  if (!ttsOk) missing.push('TTS_PROVIDER must be sarvam or azure, edge with FEATURE_FREE_SPEECH=true, or voicestudio with FEATURE_VOICESTUDIO_LIVE=true');
  if (config.TTS_PROVIDER === 'sarvam' && !config.SARVAM_API_KEY && localSpeech) missing.push('SARVAM_API_KEY / TTS_PROVIDER');
  return missing;
}

export function assertLiveProviders(config: Config): void {
  if (allowsFakeProviders(config)) return;
  const missing = liveProviderGaps(config);
  if (missing.length) {
    throw new Error(`Live providers required (set ALLOW_FAKE_PROVIDERS=true only for offline CI). Missing: ${missing.join(', ')}`);
  }
}
