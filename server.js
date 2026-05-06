import 'dotenv/config';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import {
  GraphBuilder,
  GraphTypes,
  RemoteLLMChatNode,
  RemoteTTSNode,
  TextChunkingNode,
  CustomNode,
} from '@inworld/runtime/graph';
import { stopInworldRuntime } from '@inworld/runtime';

const PORT = process.env.PORT || 3000;
const apiKey = process.env.INWORLD_API_KEY;
if (!apiKey) throw new Error('Missing INWORLD_API_KEY in .env');

// ---------------------------------------------------------------------------
// System prompt & per-session state
// ---------------------------------------------------------------------------
const systemPrompt = readFileSync(new URL('./prompt.txt', import.meta.url), 'utf-8').trim();
const sessions = new Map();

// ---------------------------------------------------------------------------
// Custom graph nodes
// ---------------------------------------------------------------------------

class UpdateStateNode extends CustomNode {
  process(_context, input) {
    const session = sessions.get(input.sessionId);
    if (!session) throw new Error(`Session not found: ${input.sessionId}`);
    session.messages.push({ role: 'user', content: input.text });
    return { messages: session.messages };
  }
}

class PromptBuilderNode extends CustomNode {
  process(_context, state) {
    return new GraphTypes.LLMChatRequest({
      messages: state.messages.map(m => ({ role: m.role, content: m.content })),
    });
  }
}

// ---------------------------------------------------------------------------
// Graph pipeline: Text -> LLM -> TextChunking -> TTS
// ---------------------------------------------------------------------------

const updateState = new UpdateStateNode({ id: 'update-state' });
const promptBuilder = new PromptBuilderNode({ id: 'prompt-builder' });

const llm = new RemoteLLMChatNode({
  id: 'llm',
  provider: 'anthropic',
  modelName: 'claude-haiku-4-5-20251001',
  stream: true,
  textGenerationConfig: { maxNewTokens: 1000, temperature: 0.8 },
});

const textChunking = new TextChunkingNode({ id: 'text-chunking' });

const tts = new RemoteTTSNode({
  id: 'tts',
  modelId: 'inworld-tts-1.5-max',
  voiceId: 'default-gikm9v3kwied0y9visc6og__jarvis',
  sampleRate: 24000,
  temperature: 0.8,
  speakingRate: 1,
});

const graph = new GraphBuilder({ id: 'chatbot', apiKey })
  .addNode(updateState)
  .addNode(promptBuilder)
  .addNode(llm)
  .addNode(textChunking)
  .addNode(tts)
  .addEdge(updateState, promptBuilder)
  .addEdge(promptBuilder, llm)
  .addEdge(llm, textChunking)
  .addEdge(textChunking, tts)
  .setStartNode(updateState)
  .setEndNode(tts)
  .build();

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------

const server = createServer((_req, res) => {
  const html = readFileSync(new URL('./index.html', import.meta.url));
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end(html);
});

const wss = new WebSocketServer({ server, path: '/ws' });

function sendJSON(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function toAudioBuffer(data) {
  if (Array.isArray(data)) return Buffer.from(new Uint8Array(data));
  if (typeof data === 'string') return Buffer.from(data, 'base64');
  if (Buffer.isBuffer(data)) return data;
  return null;
}

wss.on('connection', (ws) => {
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, {
    messages: [{ role: 'system', content: systemPrompt }],
  });
  sendJSON(ws, { type: 'SESSION_CREATED', sessionId });
  console.log(`[${sessionId}] Connected`);

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      return sendJSON(ws, { type: 'ERROR', error: 'Invalid JSON' });
    }

    if (msg.type !== 'TEXT' || !msg.text?.trim()) {
      return sendJSON(ws, { type: 'ERROR', error: 'Expected { type: "TEXT", text: "..." }' });
    }

    const interactionId = crypto.randomUUID();
    const text = msg.text.trim();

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
            sendJSON(ws, { type: 'ERROR', error: err.message || String(err), interactionId });
          },
        });
      }

      sessions.get(sessionId)?.messages.push({ role: 'assistant', content: fullResponse });
      sendJSON(ws, { type: 'TEXT_COMPLETE', text: fullResponse, interactionId });
    } catch (err) {
      console.error(`[${sessionId}] Error:`, err.message);
      sendJSON(ws, { type: 'ERROR', error: err.message, interactionId });
    }
  });

  ws.on('close', () => {
    sessions.delete(sessionId);
    console.log(`[${sessionId}] Disconnected`);
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

server.listen(PORT, () => console.log(`Listening on ws://localhost:${PORT}/ws`));

const shutdown = async () => { await stopInworldRuntime(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
