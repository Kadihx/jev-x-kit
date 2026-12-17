/**
 * Ollama System-1 provider against a fake server (no real Ollama needed).
 * Live counterpart: scripts/ollama-live-test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const { loadConfig } = await import("../dist/core/config.js");
const { resolveBackend } = await import("../dist/core/providers/index.js");
const { InputRejectedError } = await import("../dist/core/errors.js");

const models = {
  "small-decision": { capabilities: ["decision"], serving_context_length: 512 },
  "big-decision": { capabilities: ["decision"], serving_context_length: 8192 },
  "coder": { capabilities: ["completion"], serving_context_length: 100000 },
  "embedder": { capabilities: ["embedding"], serving_context_length: 512 },
  "far:cloud": { capabilities: ["decision"], serving_context_length: 999999, remote_host: "https://ollama.com" },
};

/** Requests seen by /v1/systemone, and the status it should answer with. */
const seen = [];
const chatPrompts = [];
const chatFormats = [];
const chatBodies = [];
let failWith = null;
let installed = Object.keys(models);

function answer(question) {
  if (question.type === "noul") return { type: "noul", noul: 0.9 };
  if (question.type === "score") return { type: "score", score: 2, confidence: 0.5 };
  const keys = Object.keys(question.criteria);
  const probabilities = Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.7 : 0.3 / (keys.length - 1)]));
  return { type: "choice", choice: keys[0], probabilities, confidence: 0.2 };
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const json = body ? JSON.parse(body) : {};
    if (req.url === "/api/tags") {
      return send(200, { models: installed.map((name) => ({ name, ...models[name] })) });
    }
    if (req.url === "/api/show") {
      const model = models[json.model];
      if (!model) return send(404, { error: "not found" });
      return send(200, { ...model, model_info: { "modern-bert.decision.max_head_tokens": 192 } });
    }
    if (req.url === "/v1/systemone") {
      seen.push(json);
      if (failWith) return send(failWith.status, { error: failWith.error });
      if (json.state === "boom") return send(500, { error: "boom" });
      const answers = Object.fromEntries(Object.entries(json.questions).map(([k, q]) => [k, answer(q)]));
      return send(200, { answers, usage: { input_tokens: 10, output_tokens: 0 } });
    }
    if (req.url === "/v1/chat/completions") {
      chatPrompts.push(json.messages.at(-1).content);
      chatFormats.push(json.response_format);
      chatBodies.push(json);
      return send(200, { choices: [{ message: { content: '{"probability":0.25,"score":9}' } }] });
    }
    send(404, {});
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();

const base = `http://127.0.0.1:${server.address().port}/v1`;
const closed = "http://127.0.0.1:1/v1";
const config = (env = {}) =>
  loadConfig({ OPENJEV_BASE_URL: closed, LAYA_BASE_URL: closed, OLLAMA_JEV_BASE_URL: base, ...env });
const resolve = async (env) => (await resolveBackend(config(env))).backend;
const noul = (extra = {}) => ({ kind: "noul", question: "Is this a refund request?", ...extra });

test.beforeEach(() => {
  seen.length = 0;
  failWith = null;
  installed = Object.keys(models);
});

test("auto picks the local decision model with the largest context", async () => {
  const backend = await resolve();
  await backend.noul(noul({ state: "money back" }));
  assert.equal(seen[0].model, "big-decision");
});

test("auto never picks a chat model on its own", async () => {
  installed = ["coder"];
  const backend = await resolve();
  assert.equal((await backend.noul(noul())).synthetic, true);
});

test("a configured chat model is served over chat completions", async () => {
  const backend = await resolve({ JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_MODEL: "coder" });
  const result = await backend.noul(noul());
  assert.equal(result.probability, 0.25);
  assert.equal(result.backend, "ollama_local");
  assert.equal(seen.length, 0);
});

test("chat score scale is worded by amount, not by quality", async () => {
  const backend = await resolve({ JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_MODEL: "coder" });
  await backend.score({ kind: "score", question: "How urgent is this?", levels: ["calm", "on fire"] });
  assert.match(chatPrompts.at(-1), /1 \(lowest\) to 10 \(highest\)/);
  assert.match(chatPrompts.at(-1), /lowest to highest: calm; on fire/);
  assert.doesNotMatch(chatPrompts.at(-1), /worst|best/);
  assert.equal(chatFormats.at(-1).type, "json_schema");
  assert.deepEqual(chatFormats.at(-1).json_schema.schema.required, ["score"]);
});

test("requests are adapted to the decision protocol", async () => {
  const backend = await resolve();

  const free = await backend.noul(noul());
  assert.equal(seen.at(-1).state, "n/a");
  assert.equal(free.synthetic, false);
  assert.equal(free.usage.costUsd, 0);

  const choice = await backend.choice({ kind: "choice", question: "Which team?", options: ["billing", "tech"] });
  assert.deepEqual(seen.at(-1).questions.q0.criteria, { billing: null, tech: null });
  assert.equal(choice.confidence, 0.7, "confidence is the top probability, not Ollama's entropy value");

  const score = await backend.score({ kind: "score", question: "How urgent?" });
  assert.equal(seen.at(-1).questions.q0.criteria.length, 5);
  assert.equal(score.score, 5.5, "position 2 of 0..4 maps to the middle of 1..10");

  const custom = await backend.score({ kind: "score", question: "How urgent?", min: 0, max: 100, levels: ["no", "some", "yes"] });
  assert.equal(custom.score, 100);
});

test("more than 64 questions are split into several calls", async () => {
  const backend = await resolve();
  const results = await backend.batch(Array.from({ length: 70 }, () => noul({ state: "same" })));
  assert.equal(results.length, 70);
  assert.deepEqual(seen.map((call) => Object.keys(call.questions).length).sort(), [6, 64]);
});

test("input the model would cut silently is rejected, not simulated", async () => {
  const backend = await resolve();
  const choice = (options) => backend.choice({ kind: "choice", question: "Pick", options });
  const cases = [
    () => backend.noul(noul({ question: "word ".repeat(200) })),
    () => choice(["word ".repeat(60), "b"]),
    () => choice(Array.from({ length: 80 }, (_, i) => `option-${i}`)),
    () => choice(["same", "same"]),
    () => backend.score({ kind: "score", question: "q", levels: Array.from({ length: 11 }, (_, i) => `l${i}`) }),
  ];
  for (const attempt of cases) await assert.rejects(attempt, InputRejectedError);
  assert.equal(seen.length, 0);
});

test("a server 400 is an error every time and never disables the model", async () => {
  const backend = await resolve();
  failWith = { status: 400, error: "the prompt is longer than the context length currently available" };
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => backend.noul(noul()), /context is 8192 tokens/);
  }
  failWith = null;
  assert.equal((await backend.noul(noul())).synthetic, false);
});

test("an unavailable model still falls back to the simulator, flagged", async () => {
  const backend = await resolve();
  failWith = { status: 500, error: "model load failed" };
  const { result, simulated } = await backend.track(() => backend.noul(noul()));
  assert.equal(result.synthetic, true);
  assert.equal(simulated.length, 1);
  assert.match(simulated[0], /HTTP 500/);
});

test("a parallel call is not blamed for another call's fallback", async () => {
  const backend = await resolve();
  const [failed, fine] = await Promise.all(
    ["boom", "ok"].map((state) => backend.track(() => backend.noul(noul({ state })))),
  );
  assert.equal(failed.simulated.length, 1);
  assert.equal(fine.simulated.length, 0);
});

test("limits are withdrawn once the model is disabled", async () => {
  const backend = await resolve();
  failWith = { status: 500, error: "model load failed" };
  for (let i = 0; i < 3; i++) await backend.noul(noul());
  assert.equal(backend.usageNotes, undefined);
  const { simulated } = await backend.track(() => backend.noul(noul()));
  assert.match(simulated[0], /disabled after repeated failures/);
});

test("Ollama-only chat settings are not sent to other chat servers", async () => {
  const ollama = await resolve({ JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_MODEL: "coder" });
  await ollama.noul(noul());
  assert.equal(chatBodies.at(-1).reasoning_effort, "none");

  const vllm = await resolve({ JEV_BACKEND_PROVIDER: "openjev_local", OPENJEV_BASE_URL: base });
  await vllm.score({ kind: "score", question: "How urgent?" });
  assert.equal("reasoning_effort" in chatBodies.at(-1), false);
  assert.equal(chatFormats.at(-1).type, "json_object");
});

test("an installed model with no usable capability is named as such", async () => {
  const { chain } = await resolveBackend(config({ JEV_BACKEND_PROVIDER: "ollama_local", OLLAMA_JEV_MODEL: "embedder" }));
  assert.match(chain.at(-1), /neither "decision" nor "completion"/);
});

test("limits of the active model are exposed for the calling agent", async () => {
  const backend = await resolve();
  assert.match(backend.usageNotes, /big-decision/);
  assert.match(backend.usageNotes, /under about 172 tokens/);
});
