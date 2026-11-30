import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { createChatHandler } from "../src/chat.ts";
import { presets } from "./fixtures/presets.ts";
import { mockExecutor } from "./fixtures/executor.ts";
import type { Model } from "../src/types.ts";

test("reopening SQLite restores the context, ordered turns and multiple tasks in one session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "compose-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () =>
    new TaskManager(
      mockExecutor(),
      presets,
      { switching: true, configVersion: "test" },
      new SqliteStore(join(dir, "test.db")),
    );
  const signal = new AbortController().signal;
  const model: Model = {
    complete: async (messages) => ({
      role: "assistant",
      content: messages.at(-1)!.content,
    }),
  };
  const first = open();
  const { sessionId } = await createChatHandler(
    model,
    [],
    {},
    first,
  )({ message: "first" }, signal);
  first.store.db.close();
  const next = open();
  t.after(() => next.store.db.close());
  const chat = createChatHandler(
    {
      complete: async (messages) => {
        assert.ok(
          messages.some((m) => m.role === "assistant" && m.content === "first"),
        );
        return { role: "assistant", content: "second" };
      },
    },
    [],
    {},
    next,
  );
  await chat({ sessionId, message: "continue" }, signal);
  const original = next.ensure(sessionId, "register_item")!;
  const current = next.start(sessionId, "save_note");
  const reopened = open();
  t.after(() => reopened.store.db.close());
  assert.equal(reopened.forSession(sessionId)?.id, current.id);
  assert.equal(reopened.get(original.id, sessionId).status, "paused");
  assert.equal(reopened.resume(sessionId, original.id).id, original.id);
  assert.equal(reopened.get(current.id, sessionId).status, "paused");
  assert.deepEqual(
    reopened.store.db
      .prepare("SELECT seq FROM turns WHERE session_id=? ORDER BY seq")
      .all(sessionId)
      .map((r) => r.seq),
    [1, 2],
  );
});
