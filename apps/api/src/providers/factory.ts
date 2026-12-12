import type { Config } from '../config.js';
import { allowsFakeProviders } from '../config.js';
import { FakeTelephony, type TelephonyAdapter } from './fake-telephony.js';
import { ExotelTelephony } from './exotel.js';
import { TelnyxTelephony } from './telnyx.js';
import { PlivoTelephony } from './plivo.js';

export function telephonyProviderForDestination(config: Config, toE164: string): string {
  return config.TELEPHONY_PROVIDER === 'auto'
    ? (toE164.startsWith('+91') ? 'plivo' : 'telnyx')
    : config.TELEPHONY_PROVIDER;
}

export function createTelephony(config: Config, provider = config.TELEPHONY_PROVIDER): TelephonyAdapter {
  if (provider === 'plivo') {
    if (!config.PLIVO_AUTH_ID || !config.PLIVO_AUTH_TOKEN) {
      throw new Error('Plivo credentials required for TELEPHONY_PROVIDER=plivo');
    }
    return new PlivoTelephony(config);
  }
  if (provider === 'telnyx') {
    if (!config.TELNYX_API_KEY || !config.TELNYX_CONNECTION_ID) {
      throw new Error('Telnyx credentials required for TELEPHONY_PROVIDER=telnyx');
    }
    return new TelnyxTelephony(config);
  }
  if (provider === 'exotel') {
    if (!config.EXOTEL_ACCOUNT_SID || !config.EXOTEL_API_KEY || !config.EXOTEL_API_TOKEN) {
      throw new Error('Exotel credentials required for TELEPHONY_PROVIDER=exotel');
    }
    return new ExotelTelephony(config);
  }
  if (provider === 'fake' && allowsFakeProviders(config)) {
    return new FakeTelephony();
  }
  throw new Error(`Unsupported TELEPHONY_PROVIDER=${provider} (fake adapters are disabled outside APP_ENV=test)`);
}
