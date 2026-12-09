import { mockExecutor } from "./fixtures/executor.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  parseFields,
  validateValues,
  FormValidationError,
} from "../src/form-interaction.ts";
import { Interactions, type Card } from "../src/interactions.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { presets } from "./fixtures/presets.ts";
import { createChatHandler } from "../src/chat.ts";
import { createHttpServer } from "../src/server.ts";
import type { ChatOutput, Model } from "../src/types.ts";
const fields = parseFields([
  { id: "owner", type: "text", label: "负责人", required: true },
  { id: "hours", type: "number", label: "预计工时", required: true, min: 0.01 },
]);
function fixture() {
  const tasks = new TaskManager(mockExecutor(), presets),
    ui = new Interactions(),
    cards: Card[] = [];
  tasks.ensure("s", "register_item");
  const tool = ui.tools("s", tasks, (c) => cards.push(c))[0];
  tool.execute(
    { kind: "form", title: "补充信息", fields },
    AbortSignal.timeout(1000),
  );
  return { tasks, ui, card: cards[0] };
}
const answer = {
  sessionId: "s",
  reply: "收到",
  modelCalls: 1,
  toolCalls: [],
  compression: {},
} as unknown as ChatOutput;
test("all supported field types validate without coercing or dropping unknown input", () => {
  const fs = parseFields([
    ...fields,
    { id: "note", type: "textarea", label: "备注", maxLength: 10 },
    { id: "priority", type: "select", label: "优先级", options: ["紧急", "普通"] },
    {
      id: "checks",
      type: "multiselect",
      label: "检查项",
      options: ["输入", "输出"],
    },
  ]);
  assert.deepEqual(
    validateValues(fs, {
      owner: " 小林 ",
      hours: 110,
      note: "备注",
      priority: "紧急",
      checks: ["输入"],
    }),
    { owner: "小林", hours: 110, note: "备注", priority: "紧急", checks: ["输入"] },
  );
  assert.throws(
    () =>
      validateValues(fs, {
        owner: "",
        hours: "110",
        checks: ["不存在"],
        extra: "x",
      }),
    (e) => {
      const errors = (e as FormValidationError).fieldErrors;
      return !!errors.owner && !!errors.hours && !!errors.checks && !!errors._form;
    },
  );
});
test("reject model defaults, arbitrary controls, duplicate or unsafe IDs", () => {
  for (const fs of [
    [{ id: "owner", type: "text", label: "负责人", default: "小林" }],
    [{ id: "x", type: "script", label: "x" }],
    [fields[0], fields[0]],
    [{ id: "__proto__", type: "text", label: "x" }],
  ])
    assert.throws(() => parseFields(fs));
});
test("form field values use own properties even when a valid ID matches an inherited name", () => {
  const dynamic = parseFields([
    { id: "toString", type: "select", label: "选择", optionsKey: "choices" },
  ]);
  assert.deepEqual(validateValues(dynamic, {}), {});
  assert.deepEqual(validateValues(dynamic, { toString: "value" }), { toString: "value" });
});
test("form submission remains structured, has no direct draft write or approval, and deduplicates concurrent requests", async () => {
  const { tasks, ui, card } = fixture();
  let calls = 0,
    payload: any;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const chat = async (input: any) => {
    calls++;
    payload = JSON.parse(input.message);
    await gate;
    return answer;
  };
  const a = ui.reply(
    card.id,
    "s",
    { owner: "小林", hours: 110 },
    "r1",
    tasks,
    chat,
    AbortSignal.timeout(3000),
  );
  const b = ui.reply(
    card.id,
    "s",
    { owner: "小林", hours: 110 },
    "r2",
    tasks,
    chat,
    AbortSignal.timeout(3000),
  );
  await Promise.resolve();
  release();
  await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.equal(payload.type, "form_reply");
  assert.equal(typeof payload.values.hours, "number");
  assert.deepEqual(tasks.forSession("s")!.draft, {});
  assert.equal(tasks.forSession("s")!.status, "collecting");
  await ui.reply(
    card.id,
    "s",
    { hours: 110, owner: "小林" },
    "r3",
    tasks,
    chat,
    AbortSignal.timeout(3000),
  );
  assert.equal(calls, 1);
  await assert.rejects(
    ui.reply(
      card.id,
      "s",
      { owner: "小陈", hours: 110 },
      "r4",
      tasks,
      chat,
      AbortSignal.timeout(3000),
    ),
    /不同内容/,
  );
});
test("cross-session and stale draft replies cannot call the model", async () => {
  const { tasks, ui, card } = fixture();
  const chat = async () => {
    throw new Error("must not call");
  };
  await assert.rejects(
    ui.reply(
      card.id,
      "other",
      { owner: "小林", hours: 110 },
      "r",
      tasks,
      chat,
      AbortSignal.timeout(1000),
    ),
    /不存在/,
  );
  const task = tasks.forSession("s")!;
  tasks.update(task.id, "s", 0, { title: "新标题" });
  await assert.rejects(
    ui.reply(
      card.id,
      "s",
      { owner: "小林", hours: 110 },
      "r",
      tasks,
      chat,
      AbortSignal.timeout(1000),
    ),
    /草稿已变化/,
  );
});
test("failed continuation can retry without marking the form completed", async () => {
  const { tasks, ui, card } = fixture();
  let calls = 0;
  const chat = async () => {
    if (++calls === 1) throw new Error("fail");
    return answer;
  };
  await assert.rejects(
    ui.reply(
      card.id,
      "s",
      { owner: "小林", hours: 110 },
      "r",
      tasks,
      chat,
      AbortSignal.timeout(3000),
    ),
    /fail/,
  );
  await ui.reply(
    card.id,
    "s",
    { owner: "小林", hours: 110 },
    "r",
    tasks,
    chat,
    AbortSignal.timeout(3000),
  );
  assert.equal(calls, 2);
});
test("HTTP reply uses stored schema, returns field errors and continues the existing session", async () => {
  const tasks = new TaskManager(),
    ui = new Interactions();
  let userPayload: any;
  const model: Model = {
    async complete(messages) {
      const last = messages.at(-1)!;
      if (last.content === "start")
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "f",
              name: "render_interaction",
              arguments: JSON.stringify({
                kind: "form",
                title: "补充信息",
                fields,
              }),
            },
          ],
        };
      if (last.role === "user") {
        userPayload = JSON.parse(last.content);
        return { role: "assistant", content: "收到小林110" };
      }
      return { role: "assistant", content: "请填写" };
    },
  };
  const server = createHttpServer(
    createChatHandler(model, [], {}, tasks, ui),
    "test",
    [],
    tasks,
    ui,
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, body: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const initial = await (await post("/chat", { message: "start" })).json();
    const id = initial.interactions[0].id;
    const invalid = await post(`/interactions/${id}/reply`, {
      sessionId: initial.sessionId,
      requestId: "a",
      values: { owner: "", hours: -1 },
    });
    assert.equal(invalid.status, 400);
    assert.ok((await invalid.json()).fieldErrors.hours);
    const valid = await post(`/interactions/${id}/reply`, {
      sessionId: initial.sessionId,
      requestId: "b",
      values: { owner: "小林", hours: 110 },
      stream: true,
    });
    const events = (await valid.text())
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.equal(events.at(-1).result.sessionId, initial.sessionId);
    assert.deepEqual(userPayload.values, { owner: "小林", hours: 110 });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
