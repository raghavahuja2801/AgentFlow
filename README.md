# Runtime Agentic Harness

This repository is an agentic runtime for running complex AI workflows across a browser-based web UI, Telegram, and an MCP-backed tool server.

The main runtime uses an Inworld graph to route requests through either a conversational path or a tool-using path. The tool path can call into the MCP server, which exposes a sandboxed terminal and file workspace, Google Calendar actions, and other helper tools. Responses can stream back as text and as TTS audio.

## What It Does

- Runs agentic conversations with chain tool calling.
- Exposes a WebSocket web UI for live text and audio streaming.
- Connects to Telegram for bot-based conversations.
- Uses an MCP server to access a sandboxed terminal and filesystem.
- Supports Google Calendar workflows through OAuth-backed MCP tools.
- Streams TTS responses so the assistant can speak back to users.
- Keeps session memory and loads shared memories from disk.

## Architecture

The main flow is:

1. A user message enters the Node runtime.
2. The graph decides whether the message should stay in chat mode or go through the tool path.
3. Tool mode injects memory, sends the task through a looping agent subgraph, and lets the model chain through tools until it produces a final answer.
4. The final response is truncated for speech when needed and sent through TTS.
5. The result is streamed back to the browser UI and, when enabled, to Telegram.

The key pieces are:

- Node runtime: serves the browser UI, WebSocket endpoint, and tool progress endpoint.
- Graph layer: routes requests, injects memory, and handles the tool-calling loop.
- MCP server: exposes sandboxed terminal commands, sandboxed file access, Google Calendar tools, and other integrations.
- Telegram bot: optional long-polling bot that mirrors the same agent flow.

## Features

- Browser UI with streaming assistant text.
- Tool progress cards in the UI while the agent is working.
- Optional audio playback from streamed TTS output.
- Telegram chat support with text replies and voice replies.
- Sandboxed terminal execution through MCP.
- Sandboxed file read/write through MCP.
- Google Calendar list, create, update, delete, and availability tools.
- Shared memory loading for the agent graph.

## Requirements

- Node.js 18 or newer.
- Python 3.10 or newer for the MCP server.
- An `INWORLD_API_KEY` in the root `.env` file.
- Optional: `TELEGRAM_BOT_TOKEN` if you want Telegram support.
- Optional: `ffmpeg` if you want Telegram voice replies to be converted to OGG/Opus.

## Setup

### 1. Install Node dependencies

```bash
npm install
```

### 2. Configure the root `.env`

Create a root `.env` file with at least:

```bash
INWORLD_API_KEY=your_inworld_api_key
PORT=3000
MCP_PORT=8080
TELEGRAM_BOT_TOKEN=your_optional_telegram_bot_token
```

`PORT` controls the Node runtime. `MCP_PORT` controls the MCP server port. If `TELEGRAM_BOT_TOKEN` is omitted, Telegram support stays disabled.

### 3. Set up the MCP server

The MCP server lives in `MCP/my-terminal-server` and runs inside its own virtual environment.

```bash
cd MCP/my-terminal-server
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
pip install google-auth google-auth-oauthlib google-api-python-client google-auth-httplib2 python-dotenv
```

The Google Calendar tools expect OAuth files in the MCP server directory:

- `google_credentials.json`
- `google_token.json`

If you are setting up Calendar for the first time, run the authorization helper once:

```bash
python authorize_google.py
```

That opens a browser flow, stores the token locally, and enables the calendar tools.

### 4. Start the MCP server

```bash
./run.sh
```

### 5. Start the Node runtime

From the repository root:

```bash
npm start
```

Then open the app in your browser at the local runtime URL printed in the terminal.

## Available Scripts

- `npm start`: starts the main agentic runtime in `src/index.js`.
- `npm run start:legacy`: starts the older standalone `server.js` runtime.

## Runtime Endpoints

- WebSocket UI: `/ws`
- Tool progress hook: `/tool-progress`

## MCP Tooling

The MCP server is intentionally sandboxed. It is meant to give the agent controlled access to tools without exposing the full host machine.

Current capabilities include:

- Terminal execution inside the sandbox.
- Sandbox file read/write and inspection.
- Google Calendar list, create, update, delete, and availability actions.
- Additional helper workflows already implemented in the MCP server.

## Notes

- The sandbox, virtual environment, cache folders, and Google OAuth token files are ignored by git so they do not get pushed.
- The browser UI is intentionally lightweight and streams both text and audio from the same agent response.
- The agent path uses memory plus chained tool calls, so it can work through multi-step tasks instead of replying in a single pass.

## Project Layout

- `src/`: main Node runtime, graph logic, WebSocket handler, Telegram integration, and session handling.
- `MCP/my-terminal-server/`: sandboxed MCP server and Google Calendar tooling.
- `index.html`: browser UI served by the Node runtime.
- `prompts/`: prompt fragments loaded into the runtime.
- `tts_usage.js`: utility script for TTS generation tests.
