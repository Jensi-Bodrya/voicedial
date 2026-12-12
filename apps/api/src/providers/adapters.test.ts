import { describe, expect, it } from 'vitest';
import { StartCallInput, StartCallResult, ProviderCallSnapshot } from '@voice/contracts';
import {
  exotelBusyCallback,
  exotelCallStart,
  exotelFailedCallback,
  exotelNoAnswerCallback,
  exotelStatusCallback,
  fakeStartCallInput,
} from '@voice/test-fixtures';
import { mapProviderStatus } from '@voice/domain';
import { FakeTelephony } from './fake-telephony.js';
import { parseExotelCallStart, parseExotelStatusCallback } from './exotel.js';

describe('FakeTelephony contract', () => {
  it('starts, snapshots, and fetches recordings without a network call', async () => {
    const input = StartCallInput.parse(fakeStartCallInput);
    const tel = new FakeTelephony();
    const started = StartCallResult.parse(await tel.startOutboundCall(input));
    expect(started.providerCallId).toMatch(/^fake_/);
    expect(mapProviderStatus(started.status)).toBe('INITIATED');

    const snap = ProviderCallSnapshot.parse(await tel.getCall(started.providerCallId));
    expect(mapProviderStatus(snap.status)).toBe('COMPLETED');
    const rec = await tel.fetchRecording(started.providerCallId);
    expect(rec?.url).toContain(started.providerCallId);
  });
});

describe('Exotel parser agrees with FakeTelephony mapped states', () => {
  it('parses sanitized start and callback fixtures onto the same call states', () => {
    const started = parseExotelCallStart(exotelCallStart);
    expect(started.providerCallId).toBe('exotel_call_abc');
    expect(mapProviderStatus(started.status)).toBe(mapProviderStatus('initiated'));

    const completed = parseExotelStatusCallback(exotelStatusCallback);
    expect(completed.providerCallId).toBe(started.providerCallId);
    expect(mapProviderStatus(completed.status ?? '')).toBe('COMPLETED');
    expect(mapProviderStatus(parseExotelStatusCallback(exotelBusyCallback).status ?? '')).toBe('BUSY');
    expect(mapProviderStatus(parseExotelStatusCallback(exotelNoAnswerCallback).status ?? '')).toBe('NO_ANSWER');
    expect(mapProviderStatus(parseExotelStatusCallback(exotelFailedCallback).status ?? '')).toBe('FAILED');
  });
});
