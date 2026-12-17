/**
 * System-2 client: thinking is off by default, against a fake server.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const { loadConfig } = await import("../dist/core/config.js");
const { System2Client } = await import("../dist/core/llm.js");

const bodies = [];
let strict = false;

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.url === "/v1/models") return send(200, { data: [] });
    const body = JSON.parse(raw);
    bodies.push(body);
    if (strict && "reasoning_effort" in body) return send(400, { error: "unknown value" });
    send(200, { choices: [{ message: { content: "ok" } }] });
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();

const client = (env = {}) =>
  new System2Client(loadConfig({ JEV_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, ...env }).llm);
const ask = (llm) => llm.chatText([{ role: "user", content: "hi" }]);

test.beforeEach(() => {
  bodies.length = 0;
  strict = false;
});

test("thinking is switched off by default", async () => {
  await ask(client());
  assert.equal(bodies[0].reasoning_effort, "none");
});

test("the effort can be chosen or left to the server", async () => {
  await ask(client({ JEV_LLM_REASONING_EFFORT: "high" }));
  assert.equal(bodies[0].reasoning_effort, "high");
  await ask(client({ JEV_LLM_REASONING_EFFORT: "default" }));
  assert.equal("reasoning_effort" in bodies[1], false);
});

test("a server that refuses the field is asked again without it, then not offered it", async () => {
  strict = true;
  const llm = client();
  assert.equal(await ask(llm), "ok");
  assert.equal(await ask(llm), "ok");
  assert.deepEqual(bodies.map((b) => "reasoning_effort" in b), [true, false, false]);
});
