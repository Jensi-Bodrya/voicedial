import type { IncomingMessage, ServerResponse } from 'node:http';
import app from '../bundle.js';

await app.ready();

export default function handler(request: IncomingMessage, response: ServerResponse): void {
  app.server.emit('request', request, response);
}
