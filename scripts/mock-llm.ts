/**
 * A fake OpenAI-compatible model server, for testing the cluster and benchmarking without spending API credit.
 * It answers every request with a short, harmless reply after a fixed delay (default 300 ms, like a fast real model).
 *
 *   npx tsx scripts/mock-llm.ts [port] [delayMs]
 * Then point the app at it: LLM_BASE_URL=http://localhost:4000/v1 LLM_API_KEY=mock VERIFIER_MODEL=off WRITER_MODEL=off
 */
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 4000);
const delayMs = Number(process.argv[3] ?? 300);
const replies = [
  "Thanks for getting in touch. What suburb is the job in?",
  "Got it. Could you tell me a bit more about what you need done?",
  "Thanks. And what's the best mobile number to reach you on?",
];
let n = 0;

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `mock-${++n}`,
          choices: [{ index: 0, message: { role: "assistant", content: replies[n % replies.length] }, finish_reason: "stop" }],
          usage: { prompt_tokens: Math.round(raw.length / 4), completion_tokens: 15 },
        }),
      );
    }, delayMs);
  });
}).listen(port, () => console.log(`Mock model on http://localhost:${port}/v1 (${delayMs} ms per reply)`));
