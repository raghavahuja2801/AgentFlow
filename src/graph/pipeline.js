import {
  GraphBuilder,
  KnowledgeNode,
  MCPClientComponent,
  RemoteLLMChatNode,
  RemoteLLMComponent,
  RemoteTTSNode,
  SubgraphNode,
} from '@inworld/runtime/graph';
import { apiKey, loadMemoryRecords } from '../config.js';
import {
  UpdateStateNode,
  RouterNode,
  InjectMemoryNode,
  ExtractResponseNode,
  ChatPrepNode,
  ChatExtractNode,
  isToolRoute,
  isChatRoute,
} from './nodes.js';
import { buildAgentSubgraph } from './agent_subgraph.js';

// --- Load memories from disk for KnowledgeNode --------------------------------

let memoryRecords = loadMemoryRecords();
if (memoryRecords.length === 0) {
  memoryRecords = ['No memories stored yet.'];
}

console.log(`Loaded ${memoryRecords.length} memories for KnowledgeNode`);

// --- Components ---------------------------------------------------------------

const sonnetLlm = new RemoteLLMComponent({
  id: 'sonnet-llm',
  provider: 'anthropic',
  modelName: 'claude-haiku-4-5-20251001',
  defaultConfig: { maxNewTokens: 16384, temperature: 0.3 },
});

const MCP_PORT = process.env.MCP_PORT || 8080;

const terminalMcp = new MCPClientComponent({
  id: 'terminal-plus',
  sessionConfig: {
    transport: 'http',
    endpoint: `http://127.0.0.1:${MCP_PORT}/mcp/`,
    authConfig: { type: 'http', config: { apiKey: 'local' } },
  },
});

// --- Custom looping agent subgraph -------------------------------------------

const agentSubgraph = buildAgentSubgraph({
  llmComponent: sonnetLlm,
  mcpComponent: terminalMcp,
  textGenerationConfig: { maxNewTokens: 16384, temperature: 0.3 },
});

// --- Shared nodes -------------------------------------------------------------

const updateState = new UpdateStateNode({ id: 'update-state' });
const router      = new RouterNode({ id: 'router' });

// --- Tool path nodes ----------------------------------------------------------

const memoryKnowledge = new KnowledgeNode({
  id: 'memory-knowledge',
  knowledgeId: 'knowledge/agent-memories',
  knowledgeRecords: memoryRecords,
  retrievalConfig: { threshold: 0.3, topK: 5 },
});

const injectMemory    = new InjectMemoryNode({ id: 'inject-memory' });
const mcpAgent        = new SubgraphNode({ id: 'mcp-agent', subgraphId: 'mcp_subgraph' });
const extractResponse = new ExtractResponseNode({ id: 'extract-response' });

const toolTts = new RemoteTTSNode({
  id: 'tool-tts',
  modelId: 'inworld-tts-1.5-max',
  speakerId: 'Ashley',
  sampleRate: 24000,
  temperature: 0.8,
  speakingRate: 1,
});

// --- Chat path nodes ----------------------------------------------------------

const chatPrep = new ChatPrepNode({ id: 'chat-prep' });

const chatLlm = new RemoteLLMChatNode({
  id: 'chat-llm',
  provider: 'anthropic',
  modelName: 'claude-haiku-4-5-20251001',
  textGenerationConfig: { maxNewTokens: 1024, temperature: 0.7 },
});

const chatExtract = new ChatExtractNode({ id: 'chat-extract' });

const chatTts = new RemoteTTSNode({
  id: 'chat-tts',
  modelId: 'inworld-tts-1.5-max',
  speakerId: 'Ashley',
  sampleRate: 24000,
  temperature: 0.8,
  speakingRate: 1,
});

// --- Graph -------------------------------------------------------------------
//
//                        ┌─[tool]─► Knowledge ─► InjectMemory ─► AgentLoop ─► Extract ─► ToolTTS
//  UpdateState ─► Router─┤                                        (multi-round)
//                        └─[chat]─► ChatPrep ─► ChatLLM ─► ChatExtract ─► ChatTTS

export const graph = new GraphBuilder({ id: 'chatbot', apiKey })
  // Register the custom looping subgraph (replaces addMCPSubgraph)
  .addSubgraph(agentSubgraph)
  .addComponent(sonnetLlm)
  .addComponent(terminalMcp)
  // Shared
  .addNode(updateState)
  .addNode(router)
  // Tool path
  .addNode(memoryKnowledge)
  .addNode(injectMemory)
  .addNode(mcpAgent)
  .addNode(extractResponse)
  .addNode(toolTts)
  // Chat path
  .addNode(chatPrep)
  .addNode(chatLlm)
  .addNode(chatExtract)
  .addNode(chatTts)
  // Edges: shared entry
  .addEdge(updateState, router)
  // Edges: tool path (conditional)
  .addEdge(router, memoryKnowledge, { condition: isToolRoute })
  .addEdge(memoryKnowledge, injectMemory)
  .addEdge(injectMemory, mcpAgent)
  .addEdge(mcpAgent, extractResponse)
  .addEdge(extractResponse, toolTts)
  // Edges: chat path (conditional)
  .addEdge(router, chatPrep, { condition: isChatRoute })
  .addEdge(chatPrep, chatLlm)
  .addEdge(chatLlm, chatExtract)
  .addEdge(chatExtract, chatTts)
  // Start / end
  .setStartNode(updateState)
  .setEndNodes([toolTts, chatTts])
  .build();
