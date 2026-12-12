import Link from 'next/link';

export function VoiceDialMark({ size = 28 }: { size?: number }) {
  return (
    <span className="voicedial-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none">
        <circle cx="16" cy="16" r="2.25" fill="currentColor" />
        <path
          d="M10.1 21.9a8.35 8.35 0 0 1 0-11.8"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M21.9 10.1a8.35 8.35 0 0 1 0 11.8"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M6.2 25.8a13.85 13.85 0 0 1 0-19.6"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity=".55"
        />
        <path
          d="M25.8 6.2a13.85 13.85 0 0 1 0 19.6"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity=".55"
        />
      </svg>
    </span>
  );
}

export function VoiceDialBrand({ compact = false }: { compact?: boolean }) {
  return (
    <Link href="/" className="brand" aria-label="VoiceDial home">
      <VoiceDialMark size={compact ? 25 : 30} />
      <span>VoiceDial</span>
    </Link>
  );
}
