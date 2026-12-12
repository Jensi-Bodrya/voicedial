import { describe, expect, it } from 'vitest';
import {
  conversationScenarios,
  exotelBusyCallback,
  exotelCallStart,
  exotelFailedCallback,
  exotelNoAnswerCallback,
  exotelStatusCallback,
  fakeStartCallInput,
  sarvamFinal,
  sarvamPartial,
  sarvamSpeechEnd,
} from './index.js';

describe('sanitized provider fixtures', () => {
  it('exposes Exotel start and status callbacks without live credentials', () => {
    expect(exotelCallStart.Call.Sid).toMatch(/^exotel_/);
    expect(exotelStatusCallback.CallSid).toBe(exotelCallStart.Call.Sid);
    expect(exotelBusyCallback.Status).toBe('busy');
    expect(exotelNoAnswerCallback.Status).toBe('no-answer');
    expect(exotelFailedCallback.Status).toBe('failed');
    expect(JSON.stringify(exotelCallStart)).not.toMatch(/api[_-]?key|token|secret/i);
  });

  it('exposes Sarvam partial and final events', () => {
    expect(sarvamPartial.type).toBe('partial');
    expect(sarvamFinal.type).toBe('final');
    expect(sarvamFinal.transcript).toMatch(/Haan/);
    expect(sarvamSpeechEnd.type).toBe('speech_end');
  });

  it('describes a fake outbound call that matches the telephony contract shape', () => {
    expect(fakeStartCallInput.toE164).toMatch(/^\+91/);
    expect(fakeStartCallInput.statusCallbackUrl).toMatch(/^http/);
    expect(fakeStartCallInput.idempotencyKey).toContain(':');
  });

  it('ships offline conversation scenarios including interruption, opt-out, and wrong person', () => {
    const names = conversationScenarios.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'hinglish_customer_feedback_interruption',
        'opt_out',
        'wrong_person',
        'low_confidence',
      ]),
    );
  });
});
