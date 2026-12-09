import { mockExecutor } from "./fixtures/executor.ts";
import { presets } from "./fixtures/presets.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { TaskManager, type TaskExecutor } from "../src/tasks/index.ts";
import { TaskExecutionRejected } from "../src/tasks/executor.ts";
import { createToolExecutor } from "../src/tool-executor.ts";
import { createChatHandler } from "../src/chat.ts";
import { mockModel } from "../src/mock-model.ts";
import { createHttpServer } from "../src/server.ts";
import { once } from "node:events";
const draft = {
  title: "检查清单",
  content: "核对输入并记录结果。",
  owner: "小陈",
  hours: 90,
  images: ["https://example.com/mock.jpg"],
};
test("item registration requires fields, cannot execute without confirmation, and stale version is rejected", async () => {
  const m = new TaskManager(mockExecutor(), presets);
  let t = m.ensure("s", "register_item")!;
  await assert.rejects(m.confirm(t.id, "s", 0), /未准备/);
  const executor = createToolExecutor(m.tools("s"));
  assert.equal(
    (
      await executor(
        { id: "x", name: "register_item", arguments: "{}" },
        new AbortController().signal,
      )
    ).ok,
    false,
  );
  t = m.update(t.id, "s", 0, draft);
  assert.equal(t.status, "awaiting_confirmation");
  t = m.update(t.id, "s", 1, { title: "更新的标题" });
  await assert.rejects(m.confirm(t.id, "s", 1), /过期/);
  const result = await m.confirm(t.id, "s", 2);
  assert.equal(result.result?.mock, true);
  assert.equal(result.status, "succeeded");
  const replay = await m.confirm(t.id, "s", 2);
  assert.equal(replay.result?.executionId, result.result?.executionId);
  assert.throws(() => m.update(t.id, "s", 2, { title: "再修改" }), /不能修改/);
});
test("note task shares workflow but has distinct fields and session ownership", async () => {
  const m = new TaskManager(mockExecutor(), presets);
  const t = m.ensure("a", "save_note")!;
  assert.throws(() => m.get(t.id, "b"), /不存在/);
  assert.throws(() => m.update(t.id, "a", 0, { hours: 90 }), /不支持/);
  const ready = m.update(t.id, "a", 0, { title: "标题", content: "正文" });
  assert.deepEqual(ready.missing, []);
  const result = await m.confirm(t.id, "a", 1);
  assert.equal(result.status, "succeeded");
  assert.throws(() => m.ensure("a", "register_item"), /新建对话/);
});
test("invalid fields cannot satisfy validation and cancellation blocks confirmation", async () => {
  const m = new TaskManager(mockExecutor(), presets);
  const t = m.ensure("s", "register_item")!;
  assert.throws(() => m.update(t.id, "s", 0, { hours: -1 }), /预计工时/);
  assert.throws(
    () => m.update(t.id, "s", 0, { images: ["javascript:alert(1)"] }),
    /URL/,
  );
  const partial = m.update(t.id, "s", 0, { title: " ", content: "正文" });
  assert.ok(partial.missing.includes("标题"));
  m.cancel(t.id, "s");
  await assert.rejects(m.confirm(t.id, "s", 1), /取消/);
});
test("concurrent confirmations execute once and bind the unchanged snapshot", async () => {
  let release!: () => void,
    count = 0;
  let invocation: any;
  const executor: TaskExecutor = {
    async execute(_p, d, s, key) {
      count++;
      invocation = { d, s, key };
      await new Promise<void>((r) => (release = r));
      return { mock: true, executionId: "mock-one", message: "模拟成功" };
    },
  };
  const m = new TaskManager(executor, presets);
  const t = m.ensure("s", "register_item")!;
  m.update(t.id, "s", 0, draft);
  const a = m.confirm(t.id, "s", 1),
    b = m.confirm(t.id, "s", 1);
  assert.equal(count, 1);
  assert.throws(
    () => m.update(t.id, "s", 1, { title: "偷偷修改" }),
    /不能修改/,
  );
  assert.throws(() => m.cancel(t.id, "s"), /不能取消/);
  release();
  assert.deepEqual(await a, await b);
  assert.deepEqual(invocation.d, draft);
  assert.equal(invocation.s.id, "demo");
});
test("failed execution retries the same idempotency key", async () => {
  const keys: string[] = [];
  const m = new TaskManager(
    {
      async execute(_p, _d, _s, key) {
        keys.push(key);
        if (keys.length === 1) throw new TaskExecutionRejected("test");
        return { mock: true, executionId: "mock-id", message: "ok" };
      },
    },
    presets,
  );
  const t = m.ensure("s", "save_note")!;
  m.update(t.id, "s", 0, { title: "t", content: "c" });
  assert.equal((await m.confirm(t.id, "s", 1)).status, "failed");
  assert.equal((await m.confirm(t.id, "s", 1)).status, "succeeded");
  assert.equal(keys[0], keys[1]);
});
test("HTTP task endpoints enforce version, session capability and duplicate confirmation", async () => {
  const manager = new TaskManager(mockExecutor(), presets);
  const server = createHttpServer(
    createChatHandler(mockModel, [], {}, manager),
    "mock",
    [],
    manager,
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, data: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  try {
    const chat = await (
      await post("/chat", { message: "开始", preset: "save_note" })
    ).json();
    const task = chat.task;
    assert.equal(task.preset, "save_note");
    assert.equal(
      (
        await post(`/tasks/${task.id}/confirm`, {
          sessionId: "other",
          version: 0,
        })
      ).status,
      404,
    );
    const updated = await (
      await post(`/tasks/${task.id}/draft`, {
        sessionId: chat.sessionId,
        version: 0,
        patch: { title: "测试备注", content: "测试正文" },
      })
    ).json();
    assert.equal(updated.status, "awaiting_confirmation");
    assert.equal(
      (
        await post(`/tasks/${task.id}/confirm`, {
          sessionId: chat.sessionId,
          version: 0,
        })
      ).status,
      409,
    );
    const a = await (
      await post(`/tasks/${task.id}/confirm`, {
        sessionId: chat.sessionId,
        version: 1,
      })
    ).json();
    const b = await (
      await post(`/tasks/${task.id}/confirm`, {
        sessionId: chat.sessionId,
        version: 1,
      })
    ).json();
    assert.equal(a.result.executionId, b.result.executionId);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
