import 'dotenv/config';
import { GraphBuilder, RemoteTTSNode } from "@inworld/runtime/graph";
import { stopInworldRuntime } from "@inworld/runtime";

const TTS_MODELS = [
  'inworld-tts-1',
  'inworld-tts-1-max',
  'inworld-tts-1.5-mini',
  'inworld-tts-1.5-max',
];

const SAMPLE_TEXTS = [
  "The rapid advancement of artificial intelligence has fundamentally transformed the landscape of modern computing, enabling machines to perform tasks that were once thought to be exclusively within the domain of human cognition.",
  "Throughout history, societies have grappled with the tension between technological progress and its broader implications for employment, privacy, and social cohesion.",
  "In the realm of quantum mechanics, particles exist in a superposition of states until observed, challenging our classical understanding of reality and determinism.",
  "The global supply chain is a complex interconnected web of manufacturing, logistics, and distribution networks that span multiple continents and time zones.",
  "Biodiversity loss represents one of the most pressing environmental challenges of our era, with species extinction rates accelerating at an unprecedented pace due to habitat destruction and climate change.",
  "The philosophy of language explores the relationship between words, meaning, and reality, questioning whether our linguistic frameworks accurately capture the nature of the world around us.",
  "Renewable energy technologies such as solar photovoltaics and offshore wind turbines have seen dramatic cost reductions over the past decade, making them competitive with traditional fossil fuels.",
  "The human brain, with its approximately eighty-six billion neurons forming trillions of synaptic connections, remains one of the most complex and poorly understood structures in the known universe.",
];

const apiKey = process.env.INWORLD_API_KEY;
if (!apiKey) throw new Error("Missing INWORLD_API_KEY in .env");

function getRandomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function getRandomText() {
  return SAMPLE_TEXTS[Math.floor(Math.random() * SAMPLE_TEXTS.length)];
}

// --- TTS Phase ---

async function runTTSForModel(modelId, iterations) {
  const ttsNode = new RemoteTTSNode({
    id: `tts-${modelId}`,
    modelId,
    sampleRate: 48000,
    temperature: 0.8,
    speakingRate: 1,
  });

  const graph = new GraphBuilder({ id: `tts-usage-${modelId}`, apiKey })
    .addNode(ttsNode)
    .setStartNode(ttsNode)
    .setEndNode(ttsNode)
    .build();

  console.log(`\n  Model: ${modelId} | Iterations: ${iterations}`);

  for (let i = 0; i < iterations; i++) {
    const text = getRandomText();

    try {
      const { outputStream } = await graph.start(text);

      let chunkCount = 0;

      for await (const result of outputStream) {
        await result.processResponse({
          TTSOutputStream: async (stream) => {
            for await (const _chunk of stream) {
              chunkCount++;
            }
          }
        });
      }

      process.stdout.write(`    [${i + 1}/${iterations}] ${chunkCount} audio chunks received\n`);
    } catch (error) {
      console.error(`    [${i + 1}/${iterations}] Error: ${error.message}`);
    }
  }
}

// --- Main ---

async function generateUsage() {
  console.log("Starting TTS usage generation across all models...");

  for (const modelId of TTS_MODELS) {
    const iterations = getRandomInt(3, 8);
    await runTTSForModel(modelId, iterations);
  }

  console.log("\nDone! Give your billing dashboard a few minutes to aggregate the data.");
}

process.on('SIGINT', async () => {
  await stopInworldRuntime();
  process.exit(0);
});

generateUsage().finally(() => stopInworldRuntime());
