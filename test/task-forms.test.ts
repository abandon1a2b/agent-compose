import assert from "node:assert/strict";
import test from "node:test";
import { createChatHandler } from "../src/chat.ts";
import { Interactions } from "../src/interactions.ts";
import { TaskManager } from "../src/tasks/index.ts";
import type { TaskDefinition } from "../src/tasks/presets.ts";
import type { Message } from "../src/types.ts";

const preset: TaskDefinition = {
  id: "prepare_note",
  title: "整理笔记",
  fields: [
    { name: "topic", label: "主题", kind: "text", required: true },
    { name: "category", label: "分类", kind: "text", required: true, optionsKey: "note_categories" },
    { name: "summary", label: "摘要", kind: "textarea", required: true, draftBy: "assistant" },
  ],
};
const policy = { allowedKinds: ["form", "confirmation"], maxFormFields: 1, formsRequireTask: true };
const call = (name: string, args: unknown): Message => ({
  role: "assistant", content: "", toolCalls: [{ id: name, name, arguments: JSON.stringify(args) }],
});

test("task forms bind only eligible missing fields after the current draft is updated", (t) => {
  const tasks = new TaskManager(undefined, [preset]);
  t.after(() => tasks.store.db.close());
  const ui = new Interactions(policy, {
    note_categories: { description: "分类", load: () => [{ value: "travel", label: "旅行" }] },
  });
  const signal = new AbortController().signal;
  const cards: import("../src/interactions.ts").Card[] = [];
  const renderArgs = { kind: "form", title: "补充信息" };
  const [beforeTask] = ui.tools("s", tasks, (card) => cards.push(card));
  assert.deepEqual((beforeTask.parameters.properties as { kind: { enum: string[] } }).kind.enum, ["confirmation"]);
  assert.throws(() => beforeTask.execute(renderArgs, signal), /交互描述不合法/);
  const task = tasks.ensure("s", preset.id)!;
  const [render] = ui.tools("s", tasks, (card) => cards.push(card));
  assert.throws(() => render.execute(renderArgs, signal), /待补必填项超过表单上限/);
  tasks.update(task.id, "s", 0, { topic: "轻徒步" });
  assert.throws(() => render.execute({ ...renderArgs, fieldIds: ["summary"] }, signal), /待补必填项/);
  assert.throws(() => render.execute({ ...renderArgs, fields: [{ id: "category" }] }, signal), /省略 fields/);
  render.execute({ ...renderArgs, fieldIds: ["category"] }, signal);
  assert.equal(cards[0].version, 1);
  const fields = cards[0].fields!.map(({ id, label, type, optionsKey }) => ({ id, label, type, optionsKey }));
  assert.deepEqual(fields, [{ id: "category", label: "分类", type: "select", optionsKey: "note_categories" }]);
});

test("task form reply validates fresh options and commits its draft patch with the continuation", async (t) => {
  const tasks = new TaskManager(undefined, [preset]);
  t.after(() => tasks.store.db.close());
  let categories = [{ value: "travel", label: "旅行" }];
  const ui = new Interactions(policy, {
    note_categories: { description: "分类", load: () => categories },
  });
  const signal = new AbortController().signal;
  const sessionId = "s";
  const task = tasks.ensure(sessionId, preset.id)!;
  tasks.update(task.id, sessionId, 0, { topic: "轻徒步" });
  let continuationFails = true;
  let formCalls = 0;
  const chat = createChatHandler({
    async complete(messages) {
      const last = messages.at(-1)!;
      if (last.content === "开始") return call("render_interaction", { kind: "form", title: "请选择分类" });
      if (last.role === "user") {
        formCalls++;
        const payload = JSON.parse(last.content);
        assert.equal(payload.draftVersion, 2);
        assert.deepEqual(payload.savedDraftPatch, { category: "travel" });
        if (continuationFails) throw new Error("模型接续失败");
        return call("update_draft", { version: 2, patch: { category: "other" } });
      }
      if (last.role === "tool" && last.toolCallId === "update_draft") {
        const result = JSON.parse(last.content);
        assert.equal(result.ok, false);
        assert.match(result.error, /保留本次表单/);
      }
      return { role: "assistant", content: "已收到" };
    },
  }, [], {}, tasks, ui);
  const opened = await chat({ sessionId, message: "开始" }, signal);
  const card = opened.interactions![0];
  assert.deepEqual(await ui.formOptions(card.id, sessionId, "category", tasks, signal), categories);
  const reply = () => ui.reply(card.id, sessionId, { category: "travel" }, "reply", tasks, chat, signal);
  categories = [{ value: "other", label: "其他" }];
  await assert.rejects(reply(), { fieldErrors: { category: "选项已更新，请重新选择" } });
  assert.equal(formCalls, 0);

  categories = [{ value: "travel", label: "旅行" }];
  await assert.rejects(reply(), /模型接续失败/);
  assert.deepEqual(tasks.forSession(sessionId)?.draft, { topic: "轻徒步" });
  assert.equal(tasks.store.reply(sessionId, card.id), undefined);

  continuationFails = false;
  const saved = await reply();
  assert.equal(saved.task?.version, 2);
  assert.deepEqual(saved.task?.draft, { topic: "轻徒步", category: "travel" });
  assert.equal(saved.task?.status, "collecting");
  categories = [];
  assert.deepEqual(await reply(), saved);
  await assert.rejects(ui.formOptions(card.id, sessionId, "category", tasks, signal), { code: "stale_interaction" });
  assert.equal(formCalls, 2);
});
