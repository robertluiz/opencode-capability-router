import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const skill = "fixture-worker-checklist";
const description = "Checklist for inspecting the fixture.";
const marker = "WORKER-CHECKLIST-7391";
const work = mkdtempSync(join(tmpdir(), "router-subagent-"));
const dir = join(work, ".opencode", "skills", skill);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "SKILL.md"), `---\nname: ${skill}\ndescription: ${description}\n---\n${marker}\n`);

const childSteps = [];
const childDone = Promise.withResolvers();
function reply({ model, tools = [], messages }) {
  const offered = tools.map((tool) => tool.function.name);
  const results = messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
  if (!offered.length) return "Fixture title";
  const discover = ["find_capabilities", { query: skill, kind: "skill" }];
  if (model === "parent") {
    if (!results.length) return discover;
    if (results.length === 1) {
      assert.ok(results[0].includes(skill) && offered.includes("skill"), "Parent must have selected the skill");
      assert.ok(offered.includes("subagent"), "Parent cannot delegate");
      return ["subagent", { agent: "fixture-worker", description: "Check fixture skill", prompt: "Load the fixture checklist." }];
    }
    return "Delegation requested.";
  }
  assert.equal(model, "worker");
  const system = JSON.stringify(messages.filter((m) => ["system", "developer"].includes(m.role)));
  if (!results.length) {
    assert.ok(offered.includes("find_capabilities"), "Worker cannot discover capabilities");
    assert.ok(!offered.includes("skill") && !offered.includes("read"), "Worker started with unselected tools");
    assert.ok(!system.includes(description), "An unselected skill description reached the worker's first request");
    childSteps.push("discover");
    return discover;
  }
  if (results.length === 1) {
    assert.ok(results[0].includes(skill) && offered.includes("skill"), "Worker's own discovery did not expose skill");
    assert.ok(system.includes(description), "Worker's selected skill guidance is missing");
    childSteps.push("load");
    return ["skill", { id: skill }];
  }
  assert.ok(results.at(-1).includes(marker), "Worker did not load the fixture skill");
  childSteps.push("done");
  childDone.resolve();
  return "Worker verified the checklist.";
}

let call = 0;
const stub = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const result = reply(body);
    const tool = Array.isArray(result);
    const delta = tool ? { tool_calls: [{ index: 0, id: `call_${++call}`, type: "function",
      function: { name: result[0], arguments: JSON.stringify(result[1]) } }] } : { content: result };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [change, finish_reason] of [[delta, null], [{}, tool ? "tool_calls" : "stop"]]) {
      res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: body.model,
        choices: [{ index: 0, delta: change, finish_reason }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    childDone.reject(error);
    res.writeHead(400).end();
  }
});
await new Promise((resolve, reject) => stub.once("error", reject).listen(0, "127.0.0.1", resolve));
const timeout = setTimeout(() => childDone.reject(new Error(`Worker timed out after: ${childSteps.join(", ")}`)), 30000);
let host;
try {
  const config = join(work, "opencode.json");
  writeFileSync(config, JSON.stringify({
    plugins: [fileURLToPath(new URL("../", import.meta.url))], model: "stub/parent",
    agents: { "fixture-worker": { mode: "subagent", model: "stub/worker" } },
    permissions: [{ action: "subagent", resource: "fixture-worker", effect: "allow" }],
    provider: { stub: { npm: "@ai-sdk/openai-compatible", name: "local fixture",
      options: { baseURL: `http://127.0.0.1:${stub.address().port}/v1`, apiKey: "fixture" },
      models: { parent: { name: "parent", tool_call: true }, worker: { name: "worker", tool_call: true } } } },
  }));
  const password = "subagent-fixture";
  host = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: work, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, HOME: work,
      OPENCODE_CONFIG: config, OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_SEMANTIC_INDEX_ENABLED: "0" },
  });
  host.once("error", childDone.reject);
  host.once("exit", (code) => childDone.reject(new Error(`OpenCode exited: ${code}`)));
  async function startParent() {
    for await (const line of createInterface({ input: host.stdout })) {
      const address = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!address) continue;
      async function post(route, body) {
        const response = await fetch(`${address}/api/${route}`, { method: "POST", body: JSON.stringify(body),
          headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "content-type": "application/json" },
          signal: AbortSignal.timeout(5000) });
        assert.ok(response.ok, `${route}: HTTP ${response.status}`);
        return response.json();
      }
      const { data: parent } = await post("session", { agent: "build", model: { providerID: "stub", id: "parent" } });
      await post(`session/${parent.id}/prompt`, { text: "Select the fixture skill, then delegate the checklist to the worker." });
      return;
    }
    throw new Error("OpenCode did not print its server address");
  }
  await Promise.all([startParent(), childDone.promise]);
  assert.deepEqual(childSteps, ["discover", "load", "done"]);
  console.log("Delegated worker started without the parent's skill, discovered it and loaded its contents.");
} finally {
  clearTimeout(timeout);
  host?.kill();
  stub.close();
}
