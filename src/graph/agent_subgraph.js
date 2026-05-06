import {
  CustomNode,
  GraphTypes,
  MCPCallToolNode,
  MCPListToolsNode,
  ProxyNode,
  RemoteLLMChatNode,
  SubgraphBuilder,
} from '@inworld/runtime/graph';
import { MAX_TOOL_RESULT_CHARS } from '../config.js';

const TAG = '[agent-loop]';
const MAX_ITERATIONS = 10;

function truncate(text, limit = MAX_TOOL_RESULT_CHARS) {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n...[truncated ${text.length - limit} chars]`;
}

const _s = {
  messages: [],   // Clean message history (no raw tool_call objects)
  tools: null,    // Tool definitions from ListTools
  iteration: 0,
  done: false,
  completedSteps: [], // One-line summaries of previous iterations
};

// ---- Internal custom nodes --------------------------------------------------

class InitNode extends CustomNode {
  process(_ctx, messages) {
    _s.messages = Array.isArray(messages) ? [...messages] : [];
    _s.tools = null;
    _s.iteration = 0;
    _s.done = false;
    _s.completedSteps = [];
    return messages;
  }
}

class BuildFirstRequestNode extends CustomNode {
  process(_ctx, _messages, listToolsResponse) {
    const emptySchema = { type: 'object', properties: {} };
    _s.tools = (listToolsResponse.tools || []).map(t => {
      if (t.function && (!t.function.parameters || typeof t.function.parameters !== 'object')) {
        return { ...t, function: { ...t.function, parameters: emptySchema } };
      }
      if (!t.function && (!t.parameters || typeof t.parameters !== 'object')) {
        return { ...t, parameters: emptySchema };
      }
      return t;
    });
    return new GraphTypes.LLMChatRequest({
      messages: _s.messages,
      tools: _s.tools,
    });
  }
}

class LLMGateNode extends CustomNode {
  process(_ctx, ...inputs) {
    return inputs[inputs.length - 1];
  }
}

class DispatchNode extends CustomNode {
  process(_ctx, content) {
    const toolCalls = content.toolCalls || [];
    _s.iteration++;
    _s.done = toolCalls.length === 0 || _s.iteration >= MAX_ITERATIONS;

    if (toolCalls.length > 0) {
      const callSummary = toolCalls.map(tc => {
        const a = tc.args || tc.arguments || '{}';
        const parsed = typeof a === 'string' ? (() => { try { return JSON.parse(a); } catch { return null; } })() : a;
        let summary;
        if (parsed && typeof parsed === 'object') {
          const parts = Object.entries(parsed).map(([k, v]) => {
            const s = typeof v === 'string' ? v : JSON.stringify(v);
            return s.length > 80 ? `${k}: (${s.length} chars)` : `${k}: ${s}`;
          });
          summary = `${tc.name}({${parts.join(', ')}})`;
        } else {
          const argStr = typeof a === 'string' ? a : JSON.stringify(a);
          summary = `${tc.name}(${argStr.length > 150 ? argStr.slice(0, 150) + '...' : argStr})`;
        }
        return summary;
      }).join('\n');
      _s.pendingCallSummary = callSummary;

      // Ensure every tool call has a valid `args` JSON string —
      // the C++ layer requires this field and will crash on empty input.
      toolCalls.forEach(tc => {
        if (!tc.args || tc.args === '') {
          const fallback = tc.arguments;
          if (fallback && typeof fallback === 'object') {
            tc.args = JSON.stringify(fallback);
          } else if (typeof fallback === 'string' && fallback.length > 0) {
            tc.args = fallback;
          } else {
            tc.args = '{}';
          }
        }
      });

      console.log(`${TAG} iter=${_s.iteration}/${MAX_ITERATIONS} calling: ${toolCalls.map(tc => `${tc.name}(${tc.args})`).join(', ')}`);
    } else {
      _s.messages.push({ role: 'assistant', content: content.content || '' });
      console.log(`${TAG} iter=${_s.iteration}/${MAX_ITERATIONS} done. text="${(content.content || '').slice(0, 80)}"`);
    }

    return new GraphTypes.ToolCallRequest(toolCalls);
  }
}

class LoopBackNode extends CustomNode {
  process(_ctx, toolCallResponse) {
    const rawResults = toolCallResponse?.toolCallResults || [];

    console.log(`${TAG} raw toolCallResults (${rawResults.length}):`);
    rawResults.forEach((r, i) => {
      console.log(`${TAG}   [${i}] keys=${Object.keys(r).join(',')}`);
      console.log(`${TAG}   [${i}] result=${JSON.stringify(r.result || '').slice(0, 200)}`);
      if (r.content) console.log(`${TAG}   [${i}] content=${JSON.stringify(r.content).slice(0, 200)}`);
    });

    const results = rawResults.map(r => {
      let text = r.result || r.content || '';
      if (typeof text !== 'string') {
        try { text = JSON.stringify(text); } catch { text = String(text); }
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed?.content) {
          text = parsed.content.map(c => c.text || '').join('\n');
        }
      } catch {}
      return truncate(text.trim()) || '(completed successfully, no output)';
    });

    console.log(`${TAG} parsed results: ${results.map(r => r.slice(0, 100)).join(' | ')}`);

    const stepSummary = `${_s.pendingCallSummary || 'tools'} → ${results.map(r => r.slice(0, 80)).join('; ')}`;
    _s.completedSteps.push(stepSummary);

    // Rebuild messages fresh each iteration: system + original request + progress + latest result
    const system = _s.messages.filter(m => m.role === 'system');
    const originalUser = _s.messages.find(m => m.role === 'user');

    const rebuilt = [...system];
    if (originalUser) rebuilt.push(originalUser);

    if (_s.completedSteps.length > 1) {
      rebuilt.push({
        role: 'assistant',
        content: `Steps completed so far:\n${_s.completedSteps.slice(0, -1).map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
      });
    }

    rebuilt.push({
      role: 'assistant',
      content: `I called: ${_s.pendingCallSummary || 'tools'}`,
    });

    rebuilt.push({
      role: 'user',
      content: `Tool results:\n${results.join('\n---\n')}\n\nIf the original task is now fully complete, respond with a brief 2-4 sentence spoken summary of what you accomplished. Do NOT repeat raw data, JSON, or tool output — just describe the outcome naturally. Only call another tool if a DIFFERENT step is still needed.`,
    });

    _s.messages = rebuilt;

    console.log(`${TAG} loop back → ${_s.messages.length} messages (${_s.completedSteps.length} steps completed)`);

    return new GraphTypes.LLMChatRequest({
      messages: _s.messages,
      tools: _s.tools,
    });
  }
}

class ResultNode extends CustomNode {
  process(_ctx, _input) {
    console.log(`${TAG} complete — ${_s.iteration} iteration(s), ${_s.messages.length} messages`);
    return _s.messages;
  }
}

// ---- Public builder ---------------------------------------------------------

export function buildAgentSubgraph({ llmComponent, mcpComponent, textGenerationConfig }) {
  const input      = new ProxyNode({ id: 'agent-input' });
  const init       = new InitNode({ id: 'agent-init' });
  const listTools  = new MCPListToolsNode({ id: 'agent-list-tools', mcpComponent });
  const buildFirst = new BuildFirstRequestNode({ id: 'agent-build-first' });
  const llmGate    = new LLMGateNode({ id: 'agent-llm-gate' });
  const llm        = new RemoteLLMChatNode({ id: 'agent-llm', llmComponent, textGenerationConfig });
  const dispatch   = new DispatchNode({ id: 'agent-dispatch' });
  const callTool   = new MCPCallToolNode({ id: 'agent-call-tool', mcpComponent });
  const loopBack   = new LoopBackNode({ id: 'agent-loop-back' });
  const result     = new ResultNode({ id: 'agent-result' });

  return new SubgraphBuilder('mcp_subgraph')
    .addNode(input)
    .addNode(init)
    .addNode(listTools)
    .addNode(buildFirst)
    .addNode(llmGate)
    .addNode(llm)
    .addNode(dispatch)
    .addNode(callTool)
    .addNode(loopBack)
    .addNode(result)
    .addEdge(input, init)
    .addEdge(input, listTools)
    .addEdge(init, buildFirst)
    .addEdge(listTools, buildFirst)
    .addEdge(buildFirst, llmGate)
    .addEdge(llmGate, llm)
    .addEdge(llm, dispatch)
    .addEdge(dispatch, callTool, {
      conditionRef: () => !_s.done,
      optional: true,
    })
    .addEdge(callTool, loopBack)
    .addEdge(loopBack, llmGate, { loop: true })
    .addEdge(dispatch, result, {
      conditionRef: () => _s.done,
    })
    .setStartNode(input)
    .setEndNode(result);
}
