/**
 * Live check against a running Ollama, through the MCP server as a harness sees it.
 *
 * Run:  npm run build  +  node scripts/ollama-live-test.mjs [chat-model]
 */

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const chatModel = process.argv[2] ?? "LisyNeko/qwen3.8-4b-coder:latest";

const requests = [
  { kind: "choice", question: "Which team should handle this?", options: ["billing", "tech", "sales"], state: "I was charged twice, please refund me." },
  { kind: "score", question: "How urgent is this?", state: "Production is down, all customers locked out." },
  { kind: "noul", question: "Is this a refund request?", state: "I was charged twice, please refund me." },
  { kind: "noul", question: "Is this a refund request: I want my money back?" },
];

async function run(label, env) {
  const client = new Client({ name: "live-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env, ...env } }));
  const call = async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });

  console.log(`\n=== ${label}`);
  const info = JSON.parse((await call("jev_backend_info", {})).content[0].text);
  console.log("backend:", info.backend.label);

  const reply = await call("jev_evaluate", { requests });
  const body = JSON.parse(reply.content[0].text);
  for (const r of body.results) {
    console.log(` ${r.kind}: ${r.selected ?? r.score ?? r.probability} synthetic=${r.synthetic}`);
  }
  assert.equal(body.degraded, false, "a model must answer, not the simulator");
  assert.equal(reply.content.length, 1, "no simulator warning expected");

  if (info.limits) {
    const tools = (await client.listTools()).tools;
    assert.ok(tools.find((t) => t.name === "jev_evaluate").description.includes(info.backend.label.split(" ")[1]));
    for (const [what, request] of [
      ["long question", { kind: "noul", question: "Is this relevant? ".repeat(100) }],
      ["state over context", { kind: "noul", question: "Is this relevant?", state: "word ".repeat(10_000) }],
    ]) {
      const rejected = await call("jev_evaluate", { requests: [request] });
      assert.equal(rejected.isError, true, what);
      console.log(` ${what}: ${JSON.parse(rejected.content[0].text).error.slice(0, 110)}`);
    }
  }
  await client.close();
}

await run("auto, no settings", { JEV_BACKEND_PROVIDER: "auto" });
await run(`chat model ${chatModel}`, { JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_MODEL: chatModel });

// A harness must be told when nothing but the simulator answered.
const client = new Client({ name: "live-test", version: "1.0.0" }, { capabilities: {} });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env: { ...process.env, JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_BASE_URL: "http://127.0.0.1:1/v1" },
  }),
);
const reply = await client.callTool({ name: "jev_evaluate", arguments: { requests: [requests[2]] } });
assert.match(reply.content[1]?.text ?? "", /WARNING/);
console.log(`\n=== Ollama unreachable\n ${reply.content[1].text}`);
await client.close();
console.log("\nOK");
