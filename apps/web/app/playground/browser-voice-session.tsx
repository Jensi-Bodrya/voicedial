'use client';

import { customerMessage } from '../../lib/customer-message';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { VoiceOrb } from '../components/voice-orb';

type TranscriptTurn = { speaker: string; text: string; action?: string };
type SessionState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error';

type Props = {
  agentId: string;
  languageProfile: string;
  voicePath?: 'cascaded' | 'livekit';
  voice?: 'rehan' | 'simran';
  publicPlayground?: boolean;
  disabled?: boolean;
  onTurn: (turn: TranscriptTurn) => void;
  onReset: () => void;
  onMessage: (message: string) => void;
  onActiveChange?: (active: boolean) => void;
};

type BrowserSession = {
  websocketUrl?: string;
  sessionId: string;
  expiresInSeconds: number;
  voicePath?: 'cascaded' | 'livekit';
  ttsProvider?: 'sarvam' | 'edge';
  livekitUrl?: string;
  livekitToken?: string;
  roomName?: string;
};

const FRAME_SAMPLES = 320;
const LIVEKIT_AGENT_JOIN_MS = 20_000;

function downsample(input: Float32Array, sourceRate: number): Int16Array {
  if (sourceRate === 16000) {
    return Int16Array.from(input, (sample) => Math.max(-1, Math.min(1, sample)) * 0x7fff);
  }
  const ratio = sourceRate / 16000;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const output = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(input.length, Math.floor((index + 1) * ratio));
    let total = 0;
    for (let cursor = start; cursor < end; cursor += 1) total += input[cursor];
    const sample = Math.max(-1, Math.min(1, total / Math.max(1, end - start)));
    output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

export function BrowserVoiceSession({
  agentId,
  languageProfile,
  voicePath = 'cascaded',
  voice = 'rehan',
  publicPlayground = false,
  disabled,
  onTurn,
  onReset,
  onMessage,
  onActiveChange,
}: Props) {
  const [state, setState] = useState<SessionState>('idle');
  const [level, setLevel] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const roomRef = useRef<{ disconnect: () => Promise<void> } | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const pendingSamplesRef = useRef<number[]>([]);
  const nextPlaybackAtRef = useRef(0);
  const playbackSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const livekitAudioRef = useRef<HTMLMediaElement[]>([]);
  const micStreamingRef = useRef(false);
  const activeRef = useRef(false);
  const livekitJoinTimerRef = useRef<number | null>(null);
  const isActive = ['connecting', 'listening', 'thinking', 'speaking'].includes(state);

  function clearLivekitJoinTimer() {
    if (livekitJoinTimerRef.current != null) {
      window.clearTimeout(livekitJoinTimerRef.current);
      livekitJoinTimerRef.current = null;
    }
  }

  function startMicStreaming() {
    pendingSamplesRef.current = [];
    micStreamingRef.current = true;
  }

  function cancelPlayback(smooth = false) {
    const context = contextRef.current;
    const gain = playbackGainRef.current;
    const sources = [...playbackSourcesRef.current];
    const stopSources = () => {
      for (const source of sources) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // The source may have ended between the server cancellation and this event.
        }
        source.disconnect();
        playbackSourcesRef.current.delete(source);
      }
      nextPlaybackAtRef.current = context?.currentTime ?? 0;
      if (gain && context && context.state !== 'closed') {
        gain.gain.cancelScheduledValues(context.currentTime);
        gain.gain.setValueAtTime(1, context.currentTime);
      }
    };

    if (smooth && sources.length && gain && context && context.state !== 'closed') {
      const now = context.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(0, now + 0.035);
      window.setTimeout(stopSources, 40);
      return;
    }
    stopSources();
  }

  function detachLivekitAudio() {
    for (const element of livekitAudioRef.current) {
      element.pause();
      element.srcObject = null;
      element.remove();
    }
    livekitAudioRef.current = [];
  }

  function release(sendStop = false) {
    activeRef.current = false;
    micStreamingRef.current = false;
    clearLivekitJoinTimer();
    detachLivekitAudio();
    setLevel(0);
    cancelPlayback();
    if (sendStop && socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ event: 'stop' }));
    }
    socketRef.current?.close();
    socketRef.current = null;
    void roomRef.current?.disconnect();
    roomRef.current = null;
    if (sessionIdRef.current) {
      const path = publicPlayground
        ? `/api/v1/playground/sessions/${sessionIdRef.current}`
        : `/api/v1/browser-sessions/${sessionIdRef.current}`;
      void api(path, { method: 'DELETE' }).catch(() => undefined);
      sessionIdRef.current = null;
    }
    processorRef.current?.disconnect();
    sourceRef.current?.disconnect();
    gainRef.current?.disconnect();
    playbackGainRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current = null;
    gainRef.current = null;
    playbackGainRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    void contextRef.current?.close();
    contextRef.current = null;
    pendingSamplesRef.current = [];
    nextPlaybackAtRef.current = 0;
  }

  useEffect(() => () => release(false), []);
  useEffect(() => onActiveChange?.(isActive), [isActive, onActiveChange]);

  function playPcm(buffer: ArrayBuffer) {
    const context = contextRef.current;
    if (!context || !activeRef.current || buffer.byteLength < 2) return;
    if (context.state === 'suspended') void context.resume();
    const sampleCount = Math.floor(buffer.byteLength / 2);
    const pcm = new Int16Array(buffer, 0, sampleCount);
    const audioBuffer = context.createBuffer(1, pcm.length, 16000);
    const channel = audioBuffer.getChannelData(0);
    for (let index = 0; index < pcm.length; index += 1) channel[index] = pcm[index] / 0x8000;
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(playbackGainRef.current ?? context.destination);
    const startsAt = Math.max(context.currentTime + 0.025, nextPlaybackAtRef.current);
    playbackSourcesRef.current.add(source);
    source.onended = () => {
      playbackSourcesRef.current.delete(source);
      source.disconnect();
      if (playbackSourcesRef.current.size === 0) nextPlaybackAtRef.current = context.currentTime;
    };
    source.start(startsAt);
    nextPlaybackAtRef.current = startsAt + audioBuffer.duration;
  }

  function receiveMessage(event: MessageEvent<string | ArrayBuffer>) {
    if (event.data instanceof ArrayBuffer) {
      playPcm(event.data);
      return;
    }
    let payload: {
      event?: string;
      state?: string;
      speaker?: string;
      text?: string;
      action?: string;
      message?: string;
      turnId?: string;
    };
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.event === 'thinking') {
      setState('thinking');
    }
    if (payload.event === 'transcript' && payload.speaker && payload.text) {
      onTurn({ speaker: payload.speaker, text: payload.text, action: payload.action });
      if (payload.speaker === 'caller') {
        setState('thinking');
      }
    }
    if (payload.event === 'listening') {
      setState('listening');
    }
    if (payload.event === 'audio-start') {
      setState('speaking');
    }
    if (payload.event === 'audio-cancel') {
      cancelPlayback(true);
      setState('listening');
    }
    if (payload.event === 'audio-end') {
      setState('listening');
    }
    if (payload.event === 'session' && payload.state === 'connected') {
      clearLivekitJoinTimer();
      socketRef.current?.send(JSON.stringify({ event: 'start' }));
      startMicStreaming();
      setState('thinking');
      onMessage('Voice session connected. Speak naturally, including to interrupt the agent.');
    }
    if (payload.event === 'session' && payload.state === 'ended') {
      release(false);
      setState('idle');
      onMessage('Voice session ended. The transcript is ready to review.');
    }
    if (payload.event === 'error') {
      release(false);
      setState('error');
      onMessage(customerMessage(payload.message, 'The voice session could not continue.'));
    }
  }

  async function start() {
    if (!agentId || disabled || activeRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setState('error');
      onMessage('This browser does not support live voice sessions.');
      return;
    }
    setState('connecting');
    onReset();
    onMessage(
      voicePath === 'livekit'
        ? 'Opening your live voice connection.'
        : 'Requesting microphone access and connecting to VoiceDial.',
    );
    const playbackContext = window.AudioContext ? new AudioContext() : null;
    if (playbackContext) {
      contextRef.current = playbackContext;
      void playbackContext.resume();
    }
    try {
      const session = await api<BrowserSession>(
        publicPlayground
          ? '/api/v1/playground/sessions'
          : `/api/v1/agents/${agentId}/browser-sessions`,
        {
          method: 'POST',
          body: JSON.stringify({ agentId, languageProfile, voicePath, voice }),
        },
      );
      sessionIdRef.current = session.sessionId;
      if (session.voicePath === 'livekit' || voicePath === 'livekit') {
        if (contextRef.current === playbackContext) {
          contextRef.current = null;
          void playbackContext?.close();
        }
        await startLiveKit(session);
        return;
      }
      if (!session.websocketUrl || !window.AudioContext || !window.WebSocket) {
        throw new Error(
          session.websocketUrl
            ? 'This browser does not support live voice sessions.'
            : 'browser_voice_unavailable',
        );
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;
      const context = contextRef.current ?? new AudioContext();
      await context.resume();
      contextRef.current = context;
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2048, 1, 1);
      const silentGain = context.createGain();
      const playbackGain = context.createGain();
      silentGain.gain.value = 0;
      playbackGain.gain.value = 1;
      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(context.destination);
      playbackGain.connect(context.destination);
      sourceRef.current = source;
      processorRef.current = processor;
      gainRef.current = silentGain;
      playbackGainRef.current = playbackGain;

      const socket = new WebSocket(session.websocketUrl!);
      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      activeRef.current = true;
      socket.onmessage = receiveMessage;
      socket.onerror = () => {
        release(false);
        setState('error');
        onMessage('Could not connect to the realtime voice service.');
      };
      socket.onclose = () => {
        if (!activeRef.current) return;
        release(false);
        setState('idle');
      };

      processor.onaudioprocess = (audioEvent) => {
        if (!activeRef.current) return;
        const input = audioEvent.inputBuffer.getChannelData(0);
        let squareTotal = 0;
        for (let index = 0; index < input.length; index += 1)
          squareTotal += input[index] * input[index];
        setLevel(Math.min(1, Math.sqrt(squareTotal / input.length) * 7));
        if (!micStreamingRef.current) return;
        if (socket.readyState !== WebSocket.OPEN) return;
        pendingSamplesRef.current.push(...downsample(input, context.sampleRate));
        while (pendingSamplesRef.current.length >= FRAME_SAMPLES) {
          const frame = new Int16Array(pendingSamplesRef.current.splice(0, FRAME_SAMPLES));
          socket.send(frame.buffer);
        }
      };
    } catch (error) {
      release(false);
      setState('error');
      const permissionDenied = error instanceof DOMException && error.name === 'NotAllowedError';
      const code = error instanceof Error ? error.message : '';
      onMessage(
        permissionDenied
          ? 'Microphone access was blocked. Allow it in your browser settings and try again.'
          : code === 'livekit_dispatch_failed'
            ? 'The live voice connection could not start. Please try again or contact your administrator.'
            : code === 'livekit_unavailable'
              ? 'Live voice is not available yet. Try the standard voice connection.'
              : error instanceof Error
                ? customerMessage(error.message.replaceAll('_', ' '))
                : 'The voice session could not start.',
      );
    }
  }

  async function startLiveKit(session: BrowserSession) {
    if (!session.livekitUrl || !session.livekitToken) {
      throw new Error('livekit_unavailable');
    }
    const { Room, RoomEvent, Track } = await import('livekit-client');
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    activeRef.current = true;
    // Unlock the room output on the click that started the session. Transcript
    // data still arrives if this is skipped; the spoken track does not.
    void room.startAudio().catch(() => undefined);
    room.on(RoomEvent.DataReceived, (payload) => {
      const text = new TextDecoder().decode(payload);
      receiveMessage({ data: text } as MessageEvent<string>);
    });
    room.on(RoomEvent.ParticipantConnected, () => {
      if (!activeRef.current) return;
      onMessage('Your voice assistant connected. Waiting for the greeting.');
    });
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      clearLivekitJoinTimer();
      const element = track.attach();
      element.autoplay = true;
      element.dataset.agentPlayback = 'true';
      document.body.appendChild(element);
      livekitAudioRef.current.push(element);
      void room
        .startAudio()
        .then(() => element.play())
        .catch(() => {
          void element.play().catch(() => undefined);
        });
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      const detached = track.detach();
      for (const element of detached) element.remove();
      const removed = new Set(detached);
      livekitAudioRef.current = livekitAudioRef.current.filter((element) => !removed.has(element));
    });
    room.on(RoomEvent.Disconnected, () => {
      if (!activeRef.current) return;
      release(false);
      setState('idle');
    });
    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      setLevel(speakers.some((speaker) => speaker.isLocal) ? 0.55 : 0.12);
    });
    await room.connect(session.livekitUrl, session.livekitToken);
    await room.localParticipant.setMicrophoneEnabled(true);
    setState('connecting');
    onMessage('Live voice connected. Waiting for your assistant.');
    livekitJoinTimerRef.current = window.setTimeout(() => {
      if (!activeRef.current || livekitJoinTimerRef.current == null) return;
      release(false);
      setState('error');
      onMessage('Your voice assistant did not connect in time. Please try again.');
    }, LIVEKIT_AGENT_JOIN_MS);
  }

  function stop() {
    release(true);
    setState('idle');
    onMessage('Voice session ended. The transcript is ready to review.');
  }

  const stateLabel = state === 'idle' ? 'Ready' : state.charAt(0).toUpperCase() + state.slice(1);

  return (
    <div className="browser-voice">
      <div
        className={`voice-session-orb ${isActive ? 'active' : ''} ${state}`}
        style={{ transform: `scale(${0.96 + level * 0.04})` }}
      >
        <VoiceOrb compact />
      </div>
      <div className="voice-session-copy">
        <div className="voice-session-state">
          <span className={isActive ? 'live' : ''} />
          {stateLabel}
        </div>
        <h2>Speak with this agent</h2>
        <p>
          {voicePath === 'livekit'
            ? 'Your microphone stays open while the assistant speaks, so you can interrupt.'
            : 'Your microphone audio goes directly to the realtime agent and is not sent through a phone call.'}
        </p>
        <div
          className="voice-level"
          aria-label={`Microphone level ${Math.round(level * 100)} percent`}
        >
          <span style={{ width: `${Math.max(3, level * 100)}%` }} />
        </div>
        <button
          className={`btn ${isActive ? 'secondary' : ''}`}
          type="button"
          onClick={isActive ? stop : start}
          disabled={disabled || state === 'error'}
        >
          {isActive
            ? 'End voice session'
            : state === 'error'
              ? 'Voice unavailable'
              : 'Start voice session'}
        </button>
        {state === 'error' && (
          <button className="voice-retry" type="button" onClick={() => setState('idle')}>
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
