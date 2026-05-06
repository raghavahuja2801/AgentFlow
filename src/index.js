import { readFileSync } from 'fs';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { stopInworldRuntime } from '@inworld/runtime';
import { PORT } from './config.js';
import { onConnection } from './ws/handlers.js';
import { startTelegramBot } from './telegram/handler.js';
import { bus } from './events.js';

const httpServer = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/tool-progress') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        bus.emit('tool-progress', data);
      } catch {}
      res.writeHead(200);
      res.end();
    });
    return;
  }

  const html = readFileSync(new URL('../index.html', import.meta.url));
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end(html);
});

const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
wss.on('connection', onConnection);

httpServer.listen(PORT, () => console.log(`Listening on ws://localhost:${PORT}/ws`));

const telegramBot = startTelegramBot();

const shutdown = async () => {
  telegramBot?.stop('SIGINT');
  await stopInworldRuntime();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
