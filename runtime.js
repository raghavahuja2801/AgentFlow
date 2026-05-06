import 'dotenv/config';
import { GraphBuilder, GraphTypes, RemoteLLMChatNode, RemoteTTSNode } from "@inworld/runtime/graph";
import { stopInworldRuntime } from "@inworld/runtime";

// 1. Initialize the LLM node
const llm = new RemoteLLMChatNode({
  id: "llm",
  provider: "anthropic",
  modelName: "claude-haiku-4-5-20251001",
  textGenerationConfig: {
    maxNewTokens: 1000,
    temperature: 0.8
  }
});

const apiKey = process.env.INWORLD_API_KEY;
if (!apiKey) throw new Error("Missing INWORLD_API_KEY in .env");
console.log(`Using API key: ${apiKey}`);

// 2. Build the LLM Graph
const llmGraph = new GraphBuilder({ id: 'billing-load-test', apiKey })
  .addNode(llm)
  .setStartNode(llm)
  .setEndNode(llm)
  .build();

// 3. Build the TTS Graph (inworld-tts-1.5-max) — built lazily to avoid startup health check crash
let ttsGraph;
function getTTSGraph() {
  if (!ttsGraph) {
    const ttsNode = new RemoteTTSNode({
      id: 'tts-1.5-max',
      modelId: 'inworld-tts-1.5-max',
      sampleRate: 48000,
      temperature: 0.8,
      speakingRate: 1,
    });

    ttsGraph = new GraphBuilder({ id: 'tts-usage', apiKey })
      .addNode(ttsNode)
      .setStartNode(ttsNode)
      .setEndNode(ttsNode)
      .build();
  }
  return ttsGraph;
}

// 4. Split text into chunks that fit within the TTS character limit
function splitTextForTTS(text, maxLength) {
  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    // Find the last sentence boundary within maxLength
    let splitAt = remaining.lastIndexOf('. ', maxLength);
    if (splitAt === -1 || splitAt < maxLength / 2) {
      splitAt = remaining.lastIndexOf(' ', maxLength);
    }
    if (splitAt === -1) {
      splitAt = maxLength;
    } else {
      splitAt += 1; // include the space/period
    }

    chunks.push(remaining.substring(0, splitAt).trim());
    remaining = remaining.substring(splitAt).trim();
  }

  return chunks;
}

// 5. Execution Loop
async function generateBillingUsage(iterations = 10) {
  console.log(`Starting billing generation test for ${iterations} iterations...`);
  
  for (let i = 0; i < iterations; i++) {
    console.log(`\n--- Iteration ${i + 1} of ${iterations} ---`);
    
    const prompt = `Write a highly detailed, 600-word academic essay about the socio-economic impacts of artificial intelligence on global supply chains. Include historical references, potential future scenarios, and detailed structural analysis.`;
    
    const input = new GraphTypes.LLMChatRequest({
      messages: [{ role: "user", content: prompt }]
    });

    try {
      // LLM generation
      const { outputStream } = await llmGraph.start(input);
      
      let responseText = "";
      
      for await (const result of outputStream) {
        result.processResponse({
          Content: (response) => {
             responseText += response.content;
             process.stdout.write(response.content);
          }
        });
      }
      
      console.log(`\nFinished LLM iteration. Generated approx ${responseText.split(' ').length} words.`);

      // TTS generation from the LLM output (chunked to stay under 2000 char limit)
      if (responseText.length > 0) {
        const chunks = splitTextForTTS(responseText, 1800);
        console.log(`  Running TTS on LLM output (inworld-tts-1.5-max) — ${chunks.length} chunk(s)...`);

        let totalChunkCount = 0;
        for (let c = 0; c < chunks.length; c++) {
          const { outputStream: ttsOutputStream } = await getTTSGraph().start(chunks[c]);

          for await (const result of ttsOutputStream) {
            await result.processResponse({
              TTSOutputStream: async (stream) => {
                for await (const _chunk of stream) {
                  totalChunkCount++;
                }
              }
            });
          }
        }

        console.log(`  TTS complete: ${totalChunkCount} audio chunks received.`);
      }
      
    } catch (error) {
      console.error("\nError generating usage:", error.message);
    }
  }
  
  console.log("\nDone! Give your billing dashboard a few minutes to aggregate the data.");
}

// Handle Ctrl+C gracefully
process.on('SIGINT', async () => {
  await stopInworldRuntime();
  process.exit(0);
});

// Run the script (change the number to generate more/less usage)
generateBillingUsage(10).finally(() => stopInworldRuntime());
