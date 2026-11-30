import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadKnowledgeTool } from "../src/tools/knowledge.ts";

test("lookup returns only documented fields and rejects unknown topics", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = pathToFileURL(join(dir, "guide.yaml"));
  const entry = { topic: "Overview", answer: "Example answer", source: "Guide" };
  writeFileSync(path, JSON.stringify([{ ...entry, internalNote: "editor only" }]));
  const tool = loadKnowledgeTool(path);
  const signal = new AbortController().signal;
  assert.deepEqual(await tool.execute({ topic: entry.topic }, signal), entry);
  assert.throws(() => tool.execute({ topic: "missing" }, signal), /主题/);
  writeFileSync(path, JSON.stringify([entry, entry]));
  assert.throws(() => loadKnowledgeTool(path), /重复/);
});
