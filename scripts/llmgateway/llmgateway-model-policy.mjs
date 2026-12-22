import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { startLocalGateway } from "./llmgateway-deepseek-routing.mjs";

import { localBilling } from "./billing.mjs";
import { boardGateway, coordinatorRequest } from "./board-gateway.mjs";
const blockedModels = new Set(["gpt-6.2-sol", "gpt-6.2-astra"]);
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("Pass the Codex executable and app-server arguments.");
const apiKey = process.env.LLMGATEWAY_API_KEY;
if (!apiKey) throw new Error("Paseo could not load its LLM Gateway API key.");
const token = randomBytes(32).toString("base64url");
const meter = localBilling();
const board = boardGateway(meter.forward);
const gateway = await startLocalGateway({ token, apiKey, send:board.forward });
const gatewayOptions = [
  "-c", `model_providers.llmgateway.base_url=${JSON.stringify(gateway.baseUrl)}`,
  "-c", 'model_providers.llmgateway.env_key="PASEO_GATEWAY_TOKEN"',
  "-c", "model_providers.llmgateway.supports_websockets=false",
];
const env = { ...process.env, PASEO_GATEWAY_TOKEN: token };
delete env.LLMGATEWAY_API_KEY;
const app = spawn(command, [...gatewayOptions, ...args], { env, stdio: ["pipe", "pipe", "inherit"] });

function writeLine(stream, line) {
  return new Promise(resolve => stream.write(line + "\n", resolve));
}

const output = createInterface({ input: app.stdout, crlfDelay: Infinity });
const responses = (async () => {
  for await (const line of output) await writeLine(process.stdout, line);
})();

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
app.on("error", error => {
  console.error("Could not start the Paseo Gateway provider:", error.message);
  process.exit(1);
});
app.on("close", code => {
  input.close();
  process.stdin.pause();
  process.exitCode = code ?? 1;
});
app.stdin.on("error", error => {
  if (error.code !== "EPIPE") console.error(error.message);
  input.close();
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => app.kill(signal));
}

function prepareLine(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return {line};
  }
  if (request?.id == null || typeof request.method !== "string") return {line};
  board.observe(request);
  const { params } = request;
  const model = [params?.model, params?.config?.model].find(value =>
    typeof value === "string" && blockedModels.has(value.trim().toLowerCase().split("/").at(-1)));
  if (model) return {deniedId: request.id};
  const prepared = coordinatorRequest(request);
  return {line: prepared === request ? line : JSON.stringify(prepared)};
}

try {
  for await (const line of input) {
    const {deniedId, line: prepared} = prepareLine(line);
    if (deniedId != null) {
      await writeLine(process.stdout, JSON.stringify({
        jsonrpc: "2.0", id: deniedId,
        error: { code: -32602, message: "This model is disabled on Paseo's LLM Gateway provider. Choose a different model or provider." },
      }));
      continue;
    }
    await writeLine(app.stdin, prepared);
  }
  app.stdin.end();
  await responses;
} finally {
  await gateway.close();
  await meter.flush();
}
