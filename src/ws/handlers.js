import crypto from 'crypto';
import { WebSocket } from 'ws';
import * as sessions from '../sessions.js';
import { graph } from '../graph/pipeline.js';
import { bus } from '../events.js';
import { sendJSON, toAudioBuffer } from './utils.js';

export function onConnection(ws) {
  const sessionId = crypto.randomUUID();
  sessions.create(sessionId);
  sendJSON(ws, { type: 'SESSION_CREATED', sessionId });
  console.log(`[${sessionId}] Connected`);

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return sendJSON(ws, { type: 'ERROR', error: 'Invalid JSON' });
    }

    if (msg.type !== 'TEXT' || !msg.text?.trim()) {
      return sendJSON(ws, {
        type: 'ERROR',
        error: 'Expected { type: "TEXT", text: "..." }',
      });
    }

    const interactionId = crypto.randomUUID();
    const text = msg.text.trim();

    const onProgress = (data) => {
      if (ws.readyState === WebSocket.OPEN) {
        sendJSON(ws, { type: 'TOOL_PROGRESS', ...data, interactionId });
      }
    };
    bus.on('tool-progress', onProgress);

    try {
      const { outputStream } = await graph.start({ text, sessionId, interactionId });
      let fullResponse = '';

      for await (const result of outputStream) {
        if (ws.readyState !== WebSocket.OPEN) break;

        await result.processResponse({
          TTSOutputStream: async (stream) => {
            for await (const chunk of stream) {
              if (ws.readyState !== WebSocket.OPEN) break;

              if (chunk.text) {
                fullResponse += chunk.text;
                sendJSON(ws, { type: 'TEXT_STREAM', text: chunk.text, interactionId });
              }

              const audioBuf = chunk.audio?.data && toAudioBuffer(chunk.audio.data);
              if (audioBuf) ws.send(audioBuf);
            }
          },
          error: (err) => {
            sendJSON(ws, {
              type: 'ERROR',
              error: err.message || String(err),
              interactionId,
            });
          },
        });
      }

      sessions.get(sessionId)?.messages.push({ role: 'assistant', content: fullResponse });
      sendJSON(ws, { type: 'TEXT_COMPLETE', text: fullResponse, interactionId });
    } catch (err) {
      console.error(`[${sessionId}] Error:`, err.message);
      sendJSON(ws, { type: 'ERROR', error: err.message, interactionId });
    } finally {
      bus.off('tool-progress', onProgress);
    }
  });

  ws.on('close', () => {
    sessions.remove(sessionId);
    console.log(`[${sessionId}] Disconnected`);
  });
}
