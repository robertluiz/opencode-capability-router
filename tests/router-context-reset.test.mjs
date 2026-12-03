import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import defaultRouter from "../index.ts";
import { createRouter } from "../src/candidate.ts";

const root = "ses_root", child = "ses_child";
const baseline = ["find_capabilities", "ai-memory_memory_query", "subagent", "execute"];
const descriptions = { read: "Read file contents", shell: "Run shell commands" };
const names = [...baseline, "read", "shell", "skill"];
const skill = { id: "old-skill", description: "Unique skill metadata" };
const history = [{ id: "old", role: "user" }, { id: "current", role: "user" }];
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(plugin, directory) {
  let context, discovery;
  const agent = (id) => id === root ? "build" : "fixer";
  await plugin.setup({
    location: { directory },
    session: {
      hook: async (name, fn) => { if (name === "context") context = fn; },
      get: async ({ sessionID: id }) => ({ id, parentID: id === root ? undefined : root }),
      context: async () => [{ id: "current", type: "user", time: { created: 1 } }],
    },
    permission: { hook: async () => {} },
    tool: {
      hook: async () => {},
      list: async () => [{ name: "read", description: descriptions.read }],
      transform: async (fn) => fn({ add: (tool) => { discovery = tool; } }),
    },
    agent: { transform: async () => {}, list: async () => [] },
    command: { list: async () => [] },
    skill: { list: async () => [skill] },
  });
  const call = (sessionID) => ({ sessionID, agent: agent(sessionID), model: { providerID: "fixture", id: "offline" } });
  return {
    async surface(sessionID = root, offered = names) {
      const guidance = "Original skill catalog";
      const event = {
        ...call(sessionID),
        tools: Object.fromEntries(offered.map((name) => [name, { description: descriptions[name] ?? "" }])),
        messages: structuredClone(history),
        system: [{ type: "text", text: `Required instructions\n${guidance}`, metadata: {
          experimental: { instructions: [{ key: "core/skill-guidance", text: guidance }] },
        } }],
      };
      await context(event);
      return { tools: Object.keys(event.tools), messages: event.messages, system: event.system.map((p) => p.text).join("\n") };
    },
    async discover(query, kind = "tool", sessionID = root) {
      return JSON.parse((await discovery.execute({ query, kind }, call(sessionID))).content);
    },
  };
}

test("private context reset preserves baseline, is idempotent, and isolates tool and skill selections", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "router-context-reset-"));
  const opencode = path.join(directory, "opencode");
  const routerData = path.join(opencode, "capability-router");
  const index = path.join(routerData, "semantic-indexes");
  const profile = process.env.OPENCODE_TAG_PROFILE || "default";
  const indexFile = path.join(index, `${hash(JSON.stringify([profile, directory]))}.json`);
  t.after(async () => {
    try { await unlink(indexFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const dir of [index, routerData, opencode, directory]) {
      try { await rmdir(dir); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  });
  const dataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = directory;
  t.after(() => { if (dataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = dataHome; });
  // Make the same-query cache path eligible: a stable user marker and a
  // matching semantic concept. A stale memo would suggest read without regranting it.
  for (const dir of [opencode, routerData, index]) await mkdir(dir);
  await writeFile(indexFile, JSON.stringify({
    version: 1,
    seen: { "tool:read": { description: hash(descriptions.read),
      concepts: { action: ["read"], object: ["file"], scope: [], effects: [], aliases: [] } } },
  }));

  const unextended = await fixture(defaultRouter, directory);
  const startup = await unextended.surface();
  assert.deepEqual(startup.tools, baseline);
  await unextended.discover("read");
  assert.deepEqual((await unextended.surface()).tools, [...startup.tools, "read"]);

  let mode, generation = 1, preparations = 0;
  const router = await fixture(createRouter(async ({ sessionID, messages }) => {
    if (sessionID !== root) return;
    preparations++;
    if (mode === "fail") throw new Error("preparation failed");
    if (mode === "defer") return { kind: "defer", reason: "unsafe boundary" };
    if (mode === "ready") return { kind: "ready", generation, messages: messages.slice(1), notice: "Reset notice" };
  }), directory);
  assert.deepEqual(await router.surface(), startup);
  await router.surface(child);
  const skillGrant = [{ kind: "skill", id: skill.id }];
  const readGrant = [{ kind: "tool", id: "read" }];
  assert.deepEqual(await router.discover(skill.id, "skill"), skillGrant);
  assert.deepEqual((await router.discover("read file")).suggestions, readGrant);
  await router.discover("shell", "tool", child);
  const before = await router.surface();
  assert.deepEqual(before.tools, [...startup.tools, "read", "skill"]);
  assert.match(before.system, /Unique skill metadata/);
  for (mode of ["defer", "fail"]) assert.deepEqual(await router.surface(), before, mode);

  mode = "ready";
  const priorPreparations = preparations;
  assert.deepEqual((await router.surface(root, ["read"])).tools, ["read"]);
  assert.equal(preparations, priorPreparations, "do not plan reset when discovery is denied");
  const first = await router.surface();
  assert.deepEqual(first.tools, startup.tools);
  assert.deepEqual(first.messages, history.slice(1));
  assert.match(first.system, /Required instructions[\s\S]*Reset notice/);
  assert.doesNotMatch(first.system, /Unique skill metadata/);
  assert.deepEqual((await router.surface(child)).tools, ["find_capabilities", "subagent", "execute", "shell"]);
  assert.deepEqual((await router.surface(root, names.filter((name) => name !== "execute"))).tools,
    startup.tools.filter((name) => name !== "execute"));

  assert.deepEqual((await router.discover("read file")).suggestions, readGrant);
  const repeated = await router.surface();
  assert.deepEqual(repeated.tools, [...startup.tools, "read"], "rediscovery must grant, not just reuse old suggestions");
  assert.deepEqual(repeated.messages, history.slice(1));
  assert.doesNotMatch(repeated.system, /Reset notice/);
  assert.deepEqual((await router.surface(root, names.filter((name) => name !== "read"))).tools, startup.tools);
  assert.deepEqual(await router.discover(skill.id, "skill"), skillGrant);
  assert.match((await router.surface()).system, /Unique skill metadata/);

  generation = 2;
  assert.deepEqual((await router.surface()).tools, startup.tools);
  await router.discover("shell");
  generation = 1;
  const stale = await router.surface();
  assert.deepEqual(stale.tools, [...startup.tools, "shell"]);
  assert.deepEqual(stale.messages, history);
  assert.doesNotMatch(stale.system, /Reset notice/);
});
