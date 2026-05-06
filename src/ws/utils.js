import { WebSocket } from 'ws';

export function sendJSON(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

export function toAudioBuffer(data) {
  if (Array.isArray(data)) return Buffer.from(new Uint8Array(data));
  if (typeof data === 'string') return Buffer.from(data, 'base64');
  if (Buffer.isBuffer(data)) return data;
  return null;
}
