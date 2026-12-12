'use client';

import { useEffect, useRef, useState } from 'react';
import { api, apiResponse } from '../../../lib/api';
import { customerMessage } from '../../../lib/customer-message';

export type SpeechProfile = {
  stack: 'workspace' | 'whisper_edge' | 'azure';
  language: string;
  voice: string;
  pace: number;
  recognitionModel?: 'auto' | 'base' | 'small';
};
export const DEFAULT_SPEECH: SpeechProfile = {
  stack: 'workspace',
  language: 'en-IN',
  voice: 'simran_en_customer',
  pace: 1,
  recognitionModel: 'auto',
};
type Voice = { id: string; name: string };
const AZURE_DEFAULTS: Record<string, Voice[]> = {
  'en-US': [
    { id: 'en-US-JennyNeural', name: 'Jenny · female' },
    { id: 'en-US-GuyNeural', name: 'Guy · male' },
    { id: 'en-US-AriaNeural', name: 'Aria · female' },
  ],
  'en-CA': [
    { id: 'en-CA-ClaraNeural', name: 'Clara · female' },
    { id: 'en-CA-LiamNeural', name: 'Liam · male' },
  ],
  'en-IN': [
    { id: 'en-IN-NeerjaNeural', name: 'Neerja · female' },
    { id: 'en-IN-PrabhatNeural', name: 'Prabhat · male' },
  ],
  'hi-IN': [
    { id: 'hi-IN-SwaraNeural', name: 'Swara · female' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur · male' },
  ],
  'hinglish-IN': [
    { id: 'hi-IN-SwaraNeural', name: 'Swara · female' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur · male' },
  ],
  'gu-IN': [
    { id: 'gu-IN-DhwaniNeural', name: 'Dhwani · female' },
    { id: 'gu-IN-NiranjanNeural', name: 'Niranjan · male' },
  ],
};
const PREMIUM_DEFAULTS: Record<string, Voice[]> = {
  'en-IN': [
    { id: 'simran_en_customer', name: 'Simran · female, customer care' },
    { id: 'sanchita_en_companion', name: 'Sanchita · female, conversational' },
    { id: 'sunny_en_social', name: 'Sunny · male, friendly sales' },
    { id: 'rohan_en_recovery', name: 'Rohan · male, calm and steady' },
  ],
  'hi-IN': [
    { id: 'aparna_hi_customer', name: 'Aparna · female, customer care' },
    { id: 'shubh_hi_customer', name: 'Shubh · male, customer care' },
    { id: 'ratan_hi_customer_expressive', name: 'Ratan · male, expressive' },
    { id: 'shubh_hi_ecomm', name: 'Shubh · male, clear and brisk' },
  ],
  'hinglish-IN': [
    { id: 'simran_enhi_customer', name: 'Simran · female, customer care' },
    { id: 'shubh_enhi_banking', name: 'Shubh · male, warm' },
    { id: 'sunny_enhi_customer', name: 'Sunny · male, customer care' },
    { id: 'shubh_enhi_companion', name: 'Shubh · male, conversational' },
  ],
  'gu-IN': [
    { id: 'pooja_gu_customer', name: 'Pooja · female, customer care' },
    { id: 'bhavik_gu_conversation', name: 'Bhavik · male, conversational' },
  ],
};
const LANGUAGES: Record<string, string> = {
  'en-US': 'English (US)',
  'en-CA': 'English (Canada)',
  'en-IN': 'English (India)',
  'hi-IN': 'Hindi',
  'hinglish-IN': 'Hinglish',
  'gu-IN': 'Gujarati (beta)',
};
const SAMPLES: Record<string, string> = {
  'en-US':
    'Hi, thanks for calling. I can help you find a convenient appointment. What day works best for you?',
  'en-CA':
    'Hello, thanks for calling. I can help you book an appointment. Which day would you prefer?',
  'en-IN':
    'Hello, thank you for calling. I can help you with your appointment. What time would be convenient for you?',
  'hi-IN': 'नमस्ते, कॉल करने के लिए धन्यवाद। आपके लिए कौन सा समय ठीक रहेगा?',
  'hinglish-IN': 'नमस्ते, thank you for calling. आपके लिए कौन सा time ठीक रहेगा?',
  'gu-IN': 'નમસ્તે, કૉલ કરવા બદલ આભાર. તમારા માટે કયો સમય અનુકૂળ રહેશે?',
};
type Options = {
  freeSpeech: { ready: boolean; reason: string };
  azureSpeech?: { ready: boolean; reason: string };
  voices: Record<string, Voice[]>;
  premiumVoices?: Record<string, Voice[]>;
  azureVoices?: Record<string, Voice[]>;
};

let optionsRequest: Promise<Options> | null = null;
/**
 * Speech availability and voices, asked once per page. The agent editor starts this alongside the
 * agent itself, so the voice list is ready when the form renders.
 */
export function loadSpeechOptions(): Promise<Options> {
  optionsRequest ??= api<Options>('/api/v1/speech-options').catch((error) => {
    optionsRequest = null;
    throw error;
  });
  return optionsRequest;
}

export function SpeechFields({
  value,
  onChange,
}: {
  value: SpeechProfile;
  onChange: (value: SpeechProfile) => void;
}) {
  const [options, setOptions] = useState<Options | null>(null);
  const [sample, setSample] = useState(SAMPLES[value.language] ?? SAMPLES['en-US']);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [audioUrl, setAudioUrl] = useState('');
  const [previewName, setPreviewName] = useState('');
  const request = useRef<AbortController | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    let active = true;
    loadSpeechOptions()
      .then((data) => {
        if (active) setOptions(data);
      })
      .catch(() => {
        if (active)
          setOptions({
            freeSpeech: {
              ready: false,
              reason:
                'Speech availability could not be checked. Save your draft and try again later.',
            },
            voices: {},
          });
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    setSample(SAMPLES[value.language] ?? SAMPLES['en-US']);
  }, [value.language]);
  // Cancel stale auditions on configuration changes and unmount; never let one voice finish over another.
  useEffect(() => {
    request.current?.abort();
    audio.current?.pause();
    setAudioUrl('');
    setLoading(null);
    setError('');
    return () => {
      request.current?.abort();
      audio.current?.pause();
    };
  }, [value.stack, value.language, value.pace, sample]);
  useEffect(() => {
    if (!audioUrl) return;
    void audio.current?.play().catch(() => {
      /* Browser may require pressing the audio play control. */
    });
    return () => URL.revokeObjectURL(audioUrl);
  }, [audioUrl]);

  const catalogueFor = (stack: SpeechProfile['stack']) =>
    stack === 'azure'
      ? (options?.azureVoices ?? AZURE_DEFAULTS)
      : stack === 'whisper_edge'
        ? { ...AZURE_DEFAULTS, ...options?.voices }
        : (options?.premiumVoices ?? PREMIUM_DEFAULTS);
  const catalogue = catalogueFor(value.stack);
  const voices = catalogue[value.language] ?? [];
  const displayedVoice = voices.some((v) => v.id === value.voice)
    ? value.voice
    : (voices[0]?.id ?? '');
  const update = (patch: Partial<SpeechProfile>) =>
    onChange({ ...value, voice: displayedVoice, ...patch });
  const status =
    value.stack === 'azure'
      ? options?.azureSpeech
      : value.stack === 'whisper_edge'
        ? options?.freeSpeech
        : undefined;
  const previewReady = value.stack === 'workspace' || status?.ready === true;

  async function preview(voice: Voice) {
    request.current?.abort();
    audio.current?.pause();
    setAudioUrl('');
    const controller = new AbortController();
    request.current = controller;
    setLoading(voice.id);
    setError('');
    try {
      const response = await apiResponse('/api/v1/voice-preview', {
        method: 'POST',
        body: JSON.stringify({ speech: { ...value, voice: voice.id }, text: sample.trim() }),
        signal: controller.signal,
      });
      if (!response.ok)
        throw new Error(
          response.status === 429
            ? 'Please wait a minute before previewing more voices.'
            : 'This voice could not be previewed. Check speech availability and try again.',
        );
      if (!response.headers.get('Content-Type')?.startsWith('audio/wav'))
        throw new Error('The preview did not return playable audio.');
      const blob = await response.blob();
      if (!controller.signal.aborted) {
        setPreviewName(voice.name);
        setAudioUrl(URL.createObjectURL(blob));
      }
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : 'Voice preview is unavailable.');
    } finally {
      if (request.current === controller) setLoading(null);
    }
  }

  return (
    <fieldset className="brief-fields">
      <legend>Speech configuration</legend>
      <label htmlFor="speech-stack">Speech option</label>
      <select
        id="speech-stack"
        value={value.stack}
        onChange={(event) => {
          const stack = event.target.value as SpeechProfile['stack'];
          const next = catalogueFor(stack);
          const language = next[value.language]
            ? value.language
            : stack === 'azure'
              ? 'en-US'
              : 'en-IN';
          update({ stack, language, voice: next[language][0].id });
        }}
      >
        <option value="workspace">Premium speech · India</option>
        <option value="azure">Azure voices · US, Canada & India</option>
        <option value="whisper_edge">Free speech</option>
      </select>
      <p className="field-note">
        Listen to a few voices using the same sample, then choose the one your callers should hear.
      </p>
      {value.stack !== 'workspace' && (
        <p className={status?.ready ? 'field-note' : 'notice'} role="status">
          {!options
            ? 'Checking speech availability…'
            : status?.ready
              ? 'Ready to preview and use.'
              : `${customerMessage(status?.reason, 'This speech option is not available yet.')} You can save this configuration as a draft.`}
        </p>
      )}
      {value.stack === 'whisper_edge' && (
        <>
          <p className="field-note">
            No speech API charge. Calling and other usage are billed according to your plan.
          </p>
          <label htmlFor="speech-recognition">Recognition model</label>
          <select
            id="speech-recognition"
            value={value.recognitionModel ?? 'auto'}
            onChange={(e) =>
              update({ recognitionModel: e.target.value as SpeechProfile['recognitionModel'] })
            }
          >
            <option value="auto">Language default</option>
            <option value="base">Fast · base model</option>
            <option value="small">Multilingual · small model</option>
          </select>
        </>
      )}
      <div className="brief-input-grid">
        <div>
          <label htmlFor="speech-language">Speech language</label>
          <select
            id="speech-language"
            value={value.language}
            onChange={(e) =>
              update({ language: e.target.value, voice: catalogue[e.target.value][0].id })
            }
          >
            {Object.keys(catalogue).map((language) => (
              <option key={language} value={language}>
                {LANGUAGES[language] ?? language}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="speech-voice">Speech voice</label>
          <select
            id="speech-voice"
            value={displayedVoice}
            onChange={(e) => update({ voice: e.target.value })}
          >
            {voices.map((voice) => (
              <option key={voice.id} value={voice.id}>
                {voice.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="speech-pace">Speaking speed</label>
          <select
            id="speech-pace"
            value={value.pace}
            onChange={(e) => update({ pace: Number(e.target.value) })}
          >
            <option value={0.92}>Slower</option>
            <option value={1}>Normal</option>
            <option value={1.08}>Faster</option>
          </select>
        </div>
      </div>
      <label htmlFor="voice-sample">Voice sample</label>
      <textarea
        id="voice-sample"
        rows={3}
        maxLength={300}
        value={sample}
        onChange={(e) => setSample(e.target.value)}
      />
      <p className="field-note">
        Try your own greeting or a short name, address or appointment time. Previews use your
        selected speed.
      </p>
      <div aria-label="Voice auditions" style={{ display: 'grid', gap: 8 }}>
        {voices.map((voice) => (
          <div
            key={voice.id}
            style={{
              display: 'flex',
              gap: 12,
              alignItems: 'center',
              flexWrap: 'wrap',
              paddingBlock: 8,
            }}
          >
            <span style={{ flex: 1 }}>{voice.name}</span>
            <button
              type="button"
              className="btn secondary"
              disabled={!previewReady || !sample.trim()}
              aria-label={`Preview ${voice.name}`}
              onClick={() => void preview(voice)}
            >
              {loading === voice.id ? 'Loading…' : 'Listen'}
            </button>
            <button
              type="button"
              className="btn secondary"
              aria-pressed={displayedVoice === voice.id}
              aria-label={`Use ${voice.name}`}
              onClick={() => update({ voice: voice.id })}
            >
              {displayedVoice === voice.id ? 'Selected' : 'Use voice'}
            </button>
          </div>
        ))}
      </div>
      {loading && <p role="status">Preparing voice sample…</p>}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {audioUrl && (
        <div>
          <p className="field-note">
            Preview: {previewName}. Choose “Use voice”, then save the agent setup.
          </p>
          <audio ref={audio} src={audioUrl} controls aria-label={`Voice preview: ${previewName}`} />
        </div>
      )}
    </fieldset>
  );
}
