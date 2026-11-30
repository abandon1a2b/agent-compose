import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { createChatHandler } from "../src/chat.ts";
import { feishuInbox } from "../src/channels/feishu.ts";
import type { Business } from "../src/tools/business.ts";

const business: Business = {
  name: "Test",
  role: "forum support",
  knowledgeDir: "forum",
  tool: {
    name: "guide",
    description: "guide",
    parameters: {},
    execute: () => ({}),
  },
};
function event(id: string, text: string) {
  return {
    app_id: "app",
    tenant_key: "tenant",
    sender: { sender_type: "user" },
    message: {
      message_id: id,
      chat_id: "chat",
      chat_type: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "bot" } }],
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 " + text }),
    },
  };
}

test("authorized group mentions keep context, deduplicate and resume pending replies after restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db");
  const calls: string[][] = [];
  const sent: string[] = [];
  const uuids: string[] = [];
  let failSend = true;
  function open() {
    const store = new SqliteStore(path);
    const tasks = new TaskManager(undefined, [], undefined, store);
    const chat = createChatHandler(
      {
        complete: async (messages) => {
          assert.match(messages[0].content, /forum support/);
          const inputs = messages
            .filter((m) => m.role === "user")
            .map((m) => m.content);
          calls.push(inputs);
          return { role: "assistant", content: inputs.join(" / ") };
        },
      },
      [],
      {},
      tasks,
      undefined,
      { businesses: new Map([["forum", business]]) },
    );
    return {
      store,
      inbox: feishuInbox(
        store,
        "app",
        "forum",
        chat,
        async (id, answer, uuid) => {
          uuids.push(uuid);
          if (failSend) {
            failSend = false;
            throw Error("simulated transport failure");
          }
          sent.push(id + ":" + answer);
        },
        10000,
        ["chat"],
        () => "bot",
      ),
    };
  }
  const first = open();
  const a = event("m1", "first"),
    b = event("m2", "follow up");
  first.inbox.receive({ ...a, message: { ...a.message, chat_type: "p2p" } });
  first.inbox.receive({ ...a, message: { ...a.message, mentions: [] } });
  first.inbox.receive({
    ...a,
    message: {
      ...a.message,
      mentions: [{ key: "@_user_1", id: { open_id: "other" } }],
    },
  });
  first.inbox.receive({ ...a, sender: { sender_type: "app" } });
  assert.equal(
    first.store.db.prepare("SELECT count(*) n FROM feishu_messages").get()?.n,
    0,
  );
  first.inbox.receive(a);
  first.inbox.receive(a);
  first.inbox.receive(b);
  await Promise.all([first.inbox.drain(), first.inbox.drain()]);
  assert.equal(calls.length, 1);
  first.store.db.close();
  const second = open();
  try {
    second.store.db.exec("UPDATE feishu_messages SET retry_at=0");
    second.inbox.receive(a);
    await second.inbox.drain();
    second.inbox.receive(b);
    await second.inbox.drain();
    assert.deepEqual(calls, [["first"], ["first", "follow up"]]);
    assert.deepEqual(sent, ["m1:first", "m2:first / follow up"]);
    assert.equal(uuids[0], uuids[1]);
    assert.equal(
      second.store.db.prepare("SELECT count(*) n FROM turns").get()?.n,
      2,
    );
    assert.equal(
      second.store.db.prepare("SELECT business_id FROM sessions").get()
        ?.business_id,
      "forum",
    );
  } finally {
    second.store.db.close();
  }
});

test("group approval requires the configured administrator and streams into one card", async () => {
  const store = new SqliteStore();
  const statuses: string[] = [];
  const notices: string[] = [],
    updates: string[] = [];
  let replies = 0,
    modelCalls = 0;
  const chat = createChatHandler(
    {
      complete: async (_messages, _tools, _signal, options) => {
        modelCalls++;
        options?.onDelta?.("第一段");
        await new Promise((resolve) => setTimeout(resolve, 550));
        options?.onDelta?.("。");
        return { role: "assistant", content: "第一段。" };
      },
    },
    [],
    {},
    new TaskManager(undefined, [], undefined, store),
    undefined,
    { businesses: new Map([["forum", business]]) },
  );
  const box = feishuInbox(
    store,
    "app",
    "forum",
    chat,
    async (_id, text) => {
      statuses.push(text);
    },
    5000,
    [],
    () => "bot",
    {
      approver: "owner",
      notify: async (to, _text, token) => {
        assert.equal(to, "owner");
        notices.push(token);
      },
      cards: {
        create: async () => {
          if (replies) throw Error("card unavailable");
          return "card";
        },
        send: async () => {
          replies++;
        },
        write: async (id, text, _seq, final) => {
          assert.equal(id, "card");
          if (final && !updates.includes("retry")) {
            updates.push("retry");
            throw Error("temporary final update failure");
          }
          updates.push(String(final) + ":" + text);
        },
      },
    },
  );
  const ask = event("initial", "question");
  function decide(user: string, tenant: string, action: string) {
    box.receive({
      ...ask,
      tenant_key: tenant,
      sender: { ...ask.sender, sender_id: { open_id: user } },
      message: {
        ...ask.message,
        chat_type: "p2p",
        content: JSON.stringify({ text: action + " " + notices[0] }),
      },
    });
  }
  try {
    box.receive(ask);
    box.receive(ask);
    await box.drain();
    await box.drain();
    assert.equal(notices.length, 1);
    box.receive(event("again", ""));
    await box.drain();
    assert.equal(statuses.length, 2);
    assert.ok(statuses.every((s) => s.includes("等待")));
    assert.equal(notices.length, 1);
    decide("stranger", "tenant", "批准");
    decide("owner", "other", "批准");
    box.receive(event("before-approval", "question"));
    await box.drain();
    assert.equal(modelCalls, 0);
    decide("owner", "tenant", "批准");
    await box.drain();
    assert.equal(replies, 0);
    const next = event("next", "question");
    box.receive(next);
    await box.drain();
    box.receive(next);
    store.db.exec("UPDATE feishu_messages SET retry_at=0");
    await box.drain();
    box.receive(event("ping", ""));
    await box.drain();
    assert.match(statuses.at(-1)!, /写下你的问题/);
    assert.equal(replies, 1);
    assert.equal(modelCalls, 1);
    assert.deepEqual(updates, ["false:第一段", "retry", "true:第一段。"]);
    box.receive(event("no-card", "another question"));
    await box.drain();
    assert.equal(replies, 1);
    assert.equal(statuses.at(-1), "第一段。");
    const rejected = event("other-group", "question");
    rejected.message.chat_id = "another-chat";
    box.receive(rejected);
    await box.drain();
    box.receive({
      ...ask,
      sender: { ...ask.sender, sender_id: { open_id: "owner" } },
      message: {
        ...ask.message,
        chat_type: "p2p",
        content: JSON.stringify({ text: "拒绝 " + notices[1] }),
      },
    });
    box.receive({
      ...rejected,
      message: { ...rejected.message, message_id: "after-denial" },
    });
    await box.drain();
    assert.match(statuses.at(-1)!, /拒绝/);
    assert.equal(modelCalls, 2);
  } finally {
    store.db.close();
  }
});
