import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config/index.ts";
import { createChatHandler } from "../src/chat.ts";
import { Interactions } from "../src/interactions.ts";

test("default YAML starts a plain conversation with the configured role", async () => {
  const config = loadConfig(new URL("../configs/runtime.yaml", import.meta.url),
    new URL("../configs/applications/chat.yaml", import.meta.url), {});
  assert.deepEqual(config.application.presets, []);
  const chat = createChatHandler({ complete: async (messages, tools) => {
    assert.equal(messages[0].content.trim(), config.application.role);
    assert.deepEqual(tools, []);
    return {role: "assistant", content: "你好"};
  }}, [], config.runtime.compression, undefined, new Interactions(config.runtime.interaction), config);
  const result = await chat({message: "你好"}, AbortSignal.timeout(5000));
  assert.equal(result.task, undefined);
  assert.equal(result.reply, "你好");
});

test("optional local YAML merges nested fields, replaces lists and validates the result", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "compose-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "application.yaml");
  const local = join(dir, "local.yaml");
  const runtime = new URL("../configs/runtime.yaml", import.meta.url);
  writeFileSync(app, "schemaVersion: 1\nid: chat\nrole: default\npresets: []\nsuggestions: [{label: Hi, prompt: Hello}]");
  const read = () => loadConfig(runtime, app, {}, local);
  const base = read();
  writeFileSync(local, "application: {role: private, suggestions: []}\nruntime: {compression: {keepRecentTurns: 6}}");
  const updated = read();
  assert.equal(updated.application.role, "private");
  assert.deepEqual(updated.application.suggestions, []);
  assert.deepEqual(updated.runtime.compression, {...base.runtime.compression, keepRecentTurns: 6});
  assert.notEqual(updated.version, base.version);
  writeFileSync(local, "runtime: {compression: {typo: 1}}");
  assert.throws(read, /未知字段/);
});
