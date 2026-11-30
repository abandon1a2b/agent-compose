import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadConfig, validateConfig } from "../src/config/index.ts";
import { loadBusinesses } from "../src/tools/business.ts";
import { createChatHandler } from "../src/chat.ts";
import { createHttpServer } from "../src/server.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { SqliteStore } from "../src/storage.ts";
import { Interactions } from "../src/interactions.ts";
import type { Model } from "../src/types.ts";

test("two businesses with identical guide IDs and topics stay isolated across HTTP sessions and restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "business-chat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "sessions.sqlite");
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, seq INTEGER DEFAULT 0, context_json TEXT DEFAULT '{"messages":[]}', context_task_id TEXT);
    INSERT INTO sessions(id) VALUES ('old-session')`);
  old.close();
  const profiles = Object.fromEntries(
    ["alpha", "beta"].map((id) => {
      mkdirSync(join(root, id));
      writeFileSync(
        join(root, id, "accounts.yaml"),
        JSON.stringify([
          {
            id: "register",
            module: "accounts",
            topic: "账号注册",
            answer: id + "-only",
            source: id + "/guide",
          },
        ]),
      );
      return [id, { name: id, role: id + "-role", knowledgeDir: id }];
    }),
  );
  const local = join(root, "local.yaml");
  const start = async (defaultBusiness?: string) => {
    writeFileSync(
      local,
      JSON.stringify({ businesses: profiles, defaultBusiness }),
    );
    const config = loadConfig(
      new URL("../configs/runtime.yaml", import.meta.url),
      new URL("../configs/applications/chat.yaml", import.meta.url),
      {},
      local,
    );
    const businesses = loadBusinesses(
      config.application.businesses,
      pathToFileURL(root + "/"),
    );
    const tasks = new TaskManager(
      undefined,
      [],
      undefined,
      new SqliteStore(dbPath),
    );
    const interactions = new Interactions(config.runtime.interaction);
    const model: Model = {
      complete: async (messages, tools) => {
        if (!tools.length) return { role: "assistant", content: "plain" };
        const last = messages.at(-1)!;
        if (last.role === "tool")
          return {
            role: "assistant",
            content: messages[0].content.trim() + " " + last.content,
          };
        assert.deepEqual(
          tools.map((t) => t.name),
          ["search_support_guide"],
        );
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call",
              name: "search_support_guide",
              arguments: '{"query":"账号注册"}',
            },
          ],
        };
      },
    };
    const chat = createChatHandler(model, [], {}, tasks, interactions, {
      ...config,
      businesses,
    });
    const server = createHttpServer(
      chat,
      "test",
      [],
      tasks,
      interactions,
      undefined,
      config.runtime,
      undefined,
      businesses,
      defaultBusiness,
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    return {
      post: async (body: object) => {
        const r = await fetch(url + "/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "如何注册？", ...body }),
        });
        return { status: r.status, body: await r.json() };
      },
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        tasks.store.db.close();
      },
    };
  };
  const first = await start();
  let sessionId: string;
  try {
    assert.equal((await first.post({})).body.reply, "plain");
    for (const id of ["alpha", "beta"]) {
      const result = await first.post({ businessId: id });
      assert.equal(result.status, 200);
      assert.match(result.body.reply, new RegExp(id + "-role"));
      assert.match(result.body.reply, new RegExp(id + "-only"));
      assert.doesNotMatch(
        result.body.reply,
        new RegExp(id === "alpha" ? "beta" : "alpha"),
      );
      if (id === "alpha") sessionId = result.body.sessionId;
    }
    assert.equal((await first.post({ businessId: "missing" })).status, 404);
  } finally {
    await first.close();
  }
  const second = await start("beta");
  try {
    assert.equal((await second.post({})).body.businessId, "beta");
    assert.equal(
      (await second.post({ sessionId: "old-session" })).body.reply,
      "plain",
    );
    assert.equal(
      (await second.post({ sessionId: sessionId! })).body.businessId,
      "alpha",
    );
    assert.equal(
      (await second.post({ sessionId: sessionId!, businessId: "beta" })).status,
      409,
    );
  } finally {
    await second.close();
  }
});

test("businesses cannot share knowledge directories through case aliases", () => {
  const config = loadConfig(
    new URL("../configs/runtime.yaml", import.meta.url),
    new URL("../configs/applications/chat.yaml", import.meta.url),
    {},
  );
  const business = {
    name: "Example",
    role: "Answer questions",
    knowledgeDir: "Guides",
  };
  assert.throws(
    () =>
      validateConfig(
        config.runtime,
        {
          ...config.application,
          businesses: {
            alpha: business,
            beta: { ...business, knowledgeDir: "guides" },
          },
        },
        {},
      ),
    /知识目录必须独立/,
  );
});
