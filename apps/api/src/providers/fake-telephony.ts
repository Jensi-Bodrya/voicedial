import type { StartCallInput, StartCallResult, ProviderCallSnapshot, RecordingDescriptor } from '@voice/contracts';

export interface TelephonyAdapter {
  startOutboundCall(input: StartCallInput): Promise<StartCallResult>;
  getCall(providerCallId: string): Promise<ProviderCallSnapshot>;
  hangup(providerCallId: string, reason: string): Promise<void>;
  fetchRecording(providerCallId: string): Promise<RecordingDescriptor | null>;
}

export class FakeTelephony implements TelephonyAdapter {
  async startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
    return { providerCallId: `fake_${input.idempotencyKey.replace(/[^a-z0-9]/gi, '_')}`, status: 'initiated' };
  }
  async getCall(providerCallId: string): Promise<ProviderCallSnapshot> {
    return { providerCallId, status: 'completed', durationSeconds: 90, recordingAvailable: true };
  }
  async hangup(): Promise<void> {}
  async fetchRecording(providerCallId: string): Promise<RecordingDescriptor | null> {
    return { url: `s3://voice-evidence/fake/${providerCallId}.wav`, durationMs: 90000, codec: 'pcm16' };
  }
}
