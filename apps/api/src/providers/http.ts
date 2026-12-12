import { Agent, setGlobalDispatcher } from 'undici';

/**
 * Keep upstream connections (LLM, telephony) open between a caller's turns. Node's default
 * idle timeout is 4 s, shorter than most pauses in a call, so without this nearly every turn
 * paid a fresh TCP + TLS handshake before the model could start.
 */
setGlobalDispatcher(
  new Agent({
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 120_000,
    connections: 64,
  }),
);
