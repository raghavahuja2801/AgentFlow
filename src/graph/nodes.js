import { CustomNode, GraphTypes } from '@inworld/runtime/graph';
import * as sessions from '../sessions.js';
import { chatSystemPrompt, loadMemoryRecords, MAX_HISTORY_PAIRS } from '../config.js';

const TTS_CHAR_LIMIT = 1950;

function applyWindow(messages, maxPairs = MAX_HISTORY_PAIRS) {
  const system = messages.filter(m => m.role === 'system');
  const conversation = messages.filter(m => m.role !== 'system');
  if (conversation.length <= maxPairs * 2) return messages;
  return [...system, ...conversation.slice(-maxPairs * 2)];
}

function truncateForTts(text) {
  if (text.length <= TTS_CHAR_LIMIT) return text;
  const cut = text.slice(0, TTS_CHAR_LIMIT);
  const lastSentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return lastSentence > TTS_CHAR_LIMIT * 0.5
    ? cut.slice(0, lastSentence + 1)
    : cut + '...';
}

const TAG = '[graph]';
let _currentSessionId = null;
let _lastRoute = 'chat';

// Chat-only when the message is clearly casual / conversational.
// Everything else goes to the tool path (which has memory + tools).
const CHAT_ONLY =
  /^(hey|hi|hello|yo|sup|thanks|thank you|ok|okay|sure|bye|goodbye|good morning|good night|how are you|what's up|whats up|lol|haha|nice|cool|great|awesome|sounds good|got it|no worries|np)\s*[?!.]*$/i;

// --- Shared helpers ----------------------------------------------------------

export function isToolRoute() { return _lastRoute === 'tool'; }
export function isChatRoute() { return _lastRoute === 'chat'; }

// --- Nodes -------------------------------------------------------------------

export class UpdateStateNode extends CustomNode {
  process(_context, input) {
    const session = sessions.get(input.sessionId);
    if (!session) throw new Error(`Session not found: ${input.sessionId}`);
    _currentSessionId = input.sessionId;
    session.messages.push({ role: 'user', content: input.text });
    console.log(`${TAG} UpdateState: text="${input.text.slice(0, 80)}"`);
    return input.text;
  }
}

export class RouterNode extends CustomNode {
  process(_context, text) {
    _lastRoute = CHAT_ONLY.test(text.trim()) ? 'chat' : 'tool';
    console.log(`${TAG} Router: route=${_lastRoute}`);
    return text;
  }
}

// ---- Tool path nodes --------------------------------------------------------

export class InjectMemoryNode extends CustomNode {
  process(_context, knowledgeRecords) {
    const session = sessions.get(_currentSessionId);
    if (!session) throw new Error(`Session not found: ${_currentSessionId}`);

    const messages = session.messages
      .map(m => ({ role: m.role, content: m.content }))
      .filter(m => m.content);

    let records = [];
    try {
      records = knowledgeRecords?.getRecords?.() || [];
    } catch {}

    if (records.length > 0) {
      const memoryContext =
        'Relevant memories from past sessions:\n' + records.join('\n---\n');
      messages.splice(1, 0, { role: 'system', content: memoryContext });
    }

    const windowed = applyWindow(messages);
    console.log(`${TAG} InjectMemory: ${records.length} memories, ${messages.length}→${windowed.length} messages → MCP`);
    return windowed;
  }
}

export class ExtractResponseNode extends CustomNode {
  process(_context, messages) {
    if (!Array.isArray(messages)) {
      console.log(`${TAG} ExtractResponse: unexpected type ${typeof messages}`);
      return '';
    }

    // The custom agent subgraph loops until the LLM produces a text-only response,
    // so the last assistant message should always have content.
    const last = [...messages].reverse().find(m => m.role === 'assistant' && m.content);
    const raw = last?.content || '';
    const text = truncateForTts(raw);
    if (raw.length !== text.length) console.log(`${TAG} ExtractResponse: truncated ${raw.length}→${text.length} chars for TTS`);

    console.log(`${TAG} ExtractResponse: "${text.slice(0, 120)}${text.length > 120 ? '...' : ''}"`);
    return text;
  }
}

// ---- Chat path nodes --------------------------------------------------------

export class ChatPrepNode extends CustomNode {
  process(_context, _text) {
    const session = sessions.get(_currentSessionId);
    if (!session) throw new Error(`Session not found: ${_currentSessionId}`);

    const messages = session.messages
      .map(m => ({ role: m.role, content: m.content }))
      .filter(m => m.content);

    const memories = loadMemoryRecords();
    let prompt = chatSystemPrompt;
    if (memories.length > 0) {
      prompt += '\n\n# What you know about the user\n' + memories.join('\n');
    }

    if (messages.length > 0 && messages[0].role === 'system') {
      messages[0] = { role: 'system', content: prompt };
    }

    const windowed = applyWindow(messages);
    console.log(`${TAG} ChatPrep: ${messages.length}→${windowed.length} messages, ${memories.length} memories → ChatLLM`);
    return new GraphTypes.LLMChatRequest({ messages: windowed });
  }
}

export class ChatExtractNode extends CustomNode {
  process(_context, content) {
    const raw = content?.content || '';
    const text = truncateForTts(raw);
    if (raw.length !== text.length) console.log(`${TAG} ChatExtract: truncated ${raw.length}→${text.length} chars for TTS`);
    console.log(`${TAG} ChatExtract: "${text.slice(0, 80)}${text.length > 80 ? '...' : ''}"`);
    return text;
  }
}
