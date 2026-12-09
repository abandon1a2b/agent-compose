import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createChatHandler } from "../src/chat.ts";
import { Interactions } from "../src/interactions.ts";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager, type TaskExecutor } from "../src/tasks/index.ts";
import { HttpError, type Message } from "../src/types.ts";
import { mockExecutor } from "./fixtures/executor.ts";
import { presets } from "./fixtures/presets.ts";

const response = (content: string): Message => ({ role: "assistant", content });
const call = (name: string, input: unknown): Message => ({
  ...response(""),
  toolCalls: [{ id: name, name, arguments: JSON.stringify(input) }],
});
const note = { title: "草稿标题", content: "草稿正文" };
const policy = { switching: true, configVersion: "config-1" };

test("failed turns discard draft changes, confirmation cards and task switches", async (t) => {
  const tasks = new TaskManager(mockExecutor(), presets, policy);
  t.after(() => tasks.store.db.close());
  const original = tasks.ensure("session", "save_note")!;
  const signal = new AbortController().signal;
  const interactions = new Interactions();
  let step = 0;
  let cardId = "";
  const chat = createChatHandler({
    async complete(messages) {
      if (++step === 1) return call("update_draft", { version: 0, patch: note });
      if (step === 2) return call("render_interaction", { kind: "confirmation", title: "请确认草稿" });
      cardId = JSON.parse(messages.at(-1)!.content).value.interactionId;
      throw new Error("模型调用失败");
    },
  }, [], {}, tasks, interactions);
  await assert.rejects(chat({ sessionId: "session", message: "请修改草稿" }, signal), /模型调用失败/);
  assert.ok(cardId);
  assert.deepEqual(tasks.forSession("session"), original);
  assert.equal(tasks.store.session("session")?.seq, 0);
  await assert.rejects(interactions.confirm(cardId, "session", tasks), /确认卡片不存在/);

  let attempts = 0;
  const handoff = createChatHandler({
    async complete() {
      if (++attempts === 1) return call("start_task", { preset: "register_item" });
      throw new Error("切换后模型调用失败");
    },
  }, [], {}, tasks);
  await assert.rejects(handoff({ sessionId: "session", message: "换一个任务" }, signal), /切换后模型调用失败/);
  assert.deepEqual(tasks.forSession("session"), original);
  assert.equal(tasks.store.taskRows("session").length, 1);
});

test("a concurrent task edit wins over the stale turn snapshot", async (t) => {
  const tasks = new TaskManager(mockExecutor(), presets, policy);
  t.after(() => tasks.store.db.close());
  const original = tasks.ensure("session", "save_note")!;
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const modeling = new Promise<void>((resolve) => { entered = resolve; });
  const chat = createChatHandler({
    async complete() {
      entered();
      await paused;
      return response("回复");
    },
  }, [], {}, tasks);
  const turn = chat({ sessionId: "session", message: "继续" }, new AbortController().signal);
  await modeling;
  const edited = tasks.update(original.id, "session", 0, note);
  release();
  await assert.rejects(turn, { code: "task_state_conflict" });
  assert.deepEqual(tasks.forSession("session"), edited);
  assert.equal(tasks.store.session("session")?.seq, 0);
});

test("a confirmation superseded within its own turn is discarded", async (t) => {
  const tasks = new TaskManager(mockExecutor(), presets, policy);
  t.after(() => tasks.store.db.close());
  const initial = tasks.ensure("session", "save_note")!;
  tasks.update(initial.id, "session", 0, note);
  let step = 0;
  const chat = createChatHandler({
    async complete() {
      if (++step !== 1) return response("草稿已更新");
      return {
        ...response(""),
        toolCalls: [
          ...call("render_interaction", { kind: "confirmation", title: "确认旧草稿" }).toolCalls!,
          ...call("update_draft", { version: 1, patch: { title: "新标题" } }).toolCalls!,
        ],
      };
    },
  }, [], {}, tasks);
  const result = await chat({ sessionId: "session", message: "改标题" }, new AbortController().signal);
  assert.equal(result.task?.version, 2);
  assert.deepEqual(result.interactions, []);
  assert.deepEqual(tasks.store.listTurns("session", null, 1).turns[0].result.interactions, []);
});

test("confirmation claims and unknown results survive reopening SQLite", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "agent-compose-execution-"));
  const path = join(directory, "tasks.sqlite");
  const first = new SqliteStore(path);
  const second = new SqliteStore(path);
  t.after(() => {
    first.db.close();
    second.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let invocations = 0;
  let fail!: () => void;
  const pending = new Promise<never>((_resolve, reject) => {
    fail = () => reject(new Error("下游响应丢失"));
  });
  const executor: TaskExecutor = { async execute() { invocations++; return pending; } };
  const one = new TaskManager(executor, presets, policy, first);
  const two = new TaskManager(executor, presets, policy, second);
  const task = one.ensure("session", "save_note")!;
  one.update(task.id, "session", 0, note);
  const running = one.confirm(task.id, "session", 1);
  await assert.rejects(two.confirm(task.id, "session", 1), { code: "execution_pending" });
  fail();
  assert.equal((await running).status, "execution_unknown");

  const reopened = new SqliteStore(path);
  try {
    const restored = new TaskManager(executor, presets, policy, reopened);
    assert.equal((await restored.confirm(task.id, "session", 1)).status, "execution_unknown");
    assert.equal(invocations, 1);
  } finally {
    reopened.db.close();
  }
});

test("retrying a terminal result write does not rerun the executor", async (t) => {
  let executions = 0;
  const tasks = new TaskManager({
    async execute() { executions++; return { message: "成功" }; },
  }, presets, policy);
  t.after(() => tasks.store.db.close());
  const task = tasks.ensure("session", "save_note")!;
  tasks.update(task.id, "session", 0, note);
  const save = tasks.store.saveTask.bind(tasks.store);
  let terminalWrites = 0;
  tasks.store.saveTask = (value) => {
    if (value.status === "succeeded" && ++terminalWrites === 1) throw new Error("临时写入失败");
    save(value);
  };
  assert.equal((await tasks.confirm(task.id, "session", 1)).status, "succeeded");
  assert.equal(terminalWrites, 2);
  assert.equal(executions, 1);
});

test("task restoration follows the preset contract across configuration updates", (t) => {
  const executor = mockExecutor();
  const tasks = new TaskManager(executor, presets, policy);
  t.after(() => tasks.store.db.close());
  const task = tasks.ensure("session", "save_note")!;
  const restored = new TaskManager(executor, presets.map((preset) => ({ ...preset, instructions: "新提示词" })),
    { ...policy, configVersion: "config-2" }, tasks.store);
  assert.equal(restored.get(task.id, "session").id, task.id);

  const incompatible = new TaskManager(executor, presets.map((preset) =>
    preset.id === "save_note" ? { ...preset, executor: "new-binding" } : preset), policy, tasks.store);
  assert.throws(() => incompatible.forSession("session"), { code: "task_config_incompatible" });

  const { presetVersion, ...legacy } = task;
  tasks.store.saveTask(legacy);
  assert.equal(tasks.get(task.id, "session").presetVersion, presetVersion);
  assert.throws(() => restored.get(task.id, "session"), (error: unknown) =>
    error instanceof HttpError && error.code === "task_config_incompatible");
});
