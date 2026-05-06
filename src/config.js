import 'dotenv/config';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

export const PORT = process.env.PORT || 3000;

export const apiKey = process.env.INWORLD_API_KEY;
if (!apiKey) throw new Error('Missing INWORLD_API_KEY in .env');

const __dirname = dirname(fileURLToPath(import.meta.url));
const promptsDir = join(__dirname, '..', 'prompts');

export const systemPrompt = readdirSync(promptsDir)
  .filter(f => f.endsWith('.txt'))
  .sort()
  .map(f => readFileSync(join(promptsDir, f), 'utf-8').trim())
  .join('\n\n');

export const chatSystemPrompt = readFileSync(join(promptsDir, '01_system.txt'), 'utf-8').trim();

export const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

// --- Token-budget knobs ------------------------------------------------------
export const MAX_HISTORY_PAIRS = 10;      // keep last N user/assistant exchanges
export const MAX_TOOL_RESULT_CHARS = 1000; // truncate each tool result beyond this

// Shared memory loader -- used by both tool and chat paths
const memoryFile = join(__dirname, '..', 'MCP', 'my-terminal-server', 'memory', 'memories.json');

export function loadMemoryRecords() {
  if (!existsSync(memoryFile)) return [];
  try {
    const raw = JSON.parse(readFileSync(memoryFile, 'utf-8'));
    return raw.map(
      m => `[${m.category}] ${m.content} (tags: ${(m.tags || []).join(', ') || 'none'})`,
    );
  } catch { return []; }
}
