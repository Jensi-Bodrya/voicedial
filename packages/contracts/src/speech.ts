import { z } from 'zod';

/** Curated standard neural voices; shared by selection, preview and saved agents. */
export const AZURE_VOICES = {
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
} as const;

export const VOICE_PREVIEW_TEXT = {
  'en-US':
    'Hi, thanks for calling. I can help you find a convenient appointment. What day works best for you?',
  'en-CA':
    'Hello, thanks for calling. I can help you book an appointment. Which day would you prefer?',
  'en-IN':
    'Hello, thank you for calling. I can help you with your appointment. What time would be convenient for you?',
  'hi-IN': 'नमस्ते, कॉल करने के लिए धन्यवाद। आपकी अपॉइंटमेंट के लिए कौन सा समय ठीक रहेगा?',
  'hinglish-IN':
    'नमस्ते, thank you for calling. मैं आपकी appointment book करने में मदद कर सकती हूँ। आपके लिए कौन सा time ठीक रहेगा?',
  'gu-IN': 'નમસ્તે, કૉલ કરવા બદલ આભાર. તમારી મુલાકાત માટે કયો સમય અનુકૂળ રહેશે?',
} as const;

export const EDGE_VOICES = {
  'en-US': AZURE_VOICES['en-US'],
  'en-CA': AZURE_VOICES['en-CA'],
  'en-IN': [
    { id: 'en-IN-NeerjaNeural', name: 'Neerja' },
    { id: 'en-IN-PrabhatNeural', name: 'Prabhat' },
  ],
  'hi-IN': [
    { id: 'hi-IN-SwaraNeural', name: 'Swara' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur' },
  ],
  'hinglish-IN': [
    { id: 'hi-IN-SwaraNeural', name: 'Swara' },
    { id: 'hi-IN-MadhurNeural', name: 'Madhur' },
  ],
  'gu-IN': [
    { id: 'gu-IN-DhwaniNeural', name: 'Dhwani' },
    { id: 'gu-IN-NiranjanNeural', name: 'Niranjan' },
  ],
} as const;

export const PREMIUM_VOICES = {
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
} as const;

export const AgentSpeech = z
  .object({
    stack: z.enum(['workspace', 'whisper_edge', 'azure']).default('workspace'),
    language: z.enum(['en-US', 'en-CA', 'en-IN', 'hi-IN', 'hinglish-IN', 'gu-IN']).default('en-IN'),
    voice: z.string().default('en-IN-NeerjaNeural'),
    recognitionModel: z.enum(['auto', 'base', 'small']).default('auto'),
    pace: z.union([z.literal(0.92), z.literal(1), z.literal(1.08)]).default(1),
    /** Catalogue id of the model for live replies; empty uses the workspace default. */
    replyModel: z.string().max(80).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.stack === 'workspace' && ['en-US', 'en-CA'].includes(value.language)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['stack'],
        message: 'Choose Azure voices or Free speech for US and Canadian English.',
      });
    }
    if (
      (value.stack === 'whisper_edge' || value.stack === 'azure') &&
      !(value.stack === 'azure' ? AZURE_VOICES : EDGE_VOICES)[value.language].some(
        (voice) => voice.id === value.voice,
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['voice'],
        message: 'Choose a voice for the selected language.',
      });
    }
  });
export type AgentSpeech = z.infer<typeof AgentSpeech>;
