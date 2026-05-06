import { Telegraf } from 'telegraf';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeFile, unlink } from 'fs/promises';
import { TELEGRAM_BOT_TOKEN } from '../config.js';
import * as sessions from '../sessions.js';
import { graph } from '../graph/pipeline.js';
import { toAudioBuffer } from '../ws/utils.js';

const TAG = '[telegram]';
const SAMPLE_RATE = 24000;
const NUM_CHANNELS = 1;
const BITS_PER_SAMPLE = 32;

function buildWavBuffer(pcmChunks) {
  const pcm = Buffer.concat(pcmChunks);
  const byteRate = SAMPLE_RATE * NUM_CHANNELS * (BITS_PER_SAMPLE / 8);
  const blockAlign = NUM_CHANNELS * (BITS_PER_SAMPLE / 8);
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);               // IEEE float format
  header.writeUInt16LE(NUM_CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

function convertToOgg(wavPath, oggPath) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-y', '-i', wavPath, '-c:a', 'libopus', '-b:a', '48k', oggPath],
      { timeout: 15000 },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

function sessionIdFor(chatId) {
  return `telegram:${chatId}`;
}

export function startTelegramBot() {
  if (!TELEGRAM_BOT_TOKEN) {
    console.log(`${TAG} TELEGRAM_BOT_TOKEN not set — skipping Telegram bot`);
    return null;
  }

  const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

  bot.command('start', (ctx) => {
    const sid = sessionIdFor(ctx.chat.id);
    if (!sessions.get(sid)) sessions.create(sid);
    ctx.reply('Hey! Jarvis here. Send me a message and I\'ll help you out.');
  });

  bot.command('reset', (ctx) => {
    const sid = sessionIdFor(ctx.chat.id);
    sessions.remove(sid);
    sessions.create(sid);
    ctx.reply('Session cleared — starting fresh.');
  });

  bot.on('text', async (ctx) => {
    const chatId = ctx.chat.id;
    const sid = sessionIdFor(chatId);
    const text = ctx.message.text.trim();
    if (!text) return;

    if (!sessions.get(sid)) sessions.create(sid);

    const interactionId = crypto.randomUUID();
    console.log(`${TAG} [${sid}] text="${text.slice(0, 80)}"`);

    try {
      await ctx.sendChatAction('typing');

      const { outputStream } = await graph.start({ text, sessionId: sid, interactionId });
      let fullResponse = '';
      const audioChunks = [];

      for await (const result of outputStream) {
        await result.processResponse({
          TTSOutputStream: async (stream) => {
            for await (const chunk of stream) {
              if (chunk.text) fullResponse += chunk.text;

              const audioBuf = chunk.audio?.data && toAudioBuffer(chunk.audio.data);
              if (audioBuf) audioChunks.push(audioBuf);
            }
          },
          error: (err) => {
            console.error(`${TAG} [${sid}] graph error:`, err.message);
          },
        });
      }

      sessions.get(sid)?.messages.push({ role: 'assistant', content: fullResponse });

      if (fullResponse) {
        await ctx.reply(fullResponse);
      }

      if (audioChunks.length > 0) {
        await sendVoice(ctx, audioChunks);
      }
    } catch (err) {
      console.error(`${TAG} [${sid}] Error:`, err.message);
      await ctx.reply('Sorry, something went wrong. Try again in a moment.');
    }
  });

  bot.launch({ dropPendingUpdates: true });
  console.log(`${TAG} Bot started (long polling)`);

  return bot;
}

async function sendVoice(ctx, audioChunks) {
  const id = crypto.randomUUID().slice(0, 8);
  const wavPath = join(tmpdir(), `jarvis-${id}.wav`);
  const oggPath = join(tmpdir(), `jarvis-${id}.ogg`);

  try {
    const wav = buildWavBuffer(audioChunks);
    await writeFile(wavPath, wav);
    await convertToOgg(wavPath, oggPath);
    await ctx.replyWithVoice({ source: oggPath });
  } catch (err) {
    console.warn(`${TAG} Voice send failed (ffmpeg missing?): ${err.message}`);
  } finally {
    await unlink(wavPath).catch(() => {});
    await unlink(oggPath).catch(() => {});
  }
}
