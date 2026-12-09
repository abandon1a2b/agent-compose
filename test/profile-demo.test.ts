import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createProfileApp, profileSuggestion, withProfileMock } from "../examples/profiles/app.ts";
import { parseSubmission, type ProfileDetail, sampleProfile } from "../examples/profiles/content.ts";
import { createChatHandler } from "../src/chat.ts";
import { mockModel } from "../src/mock-model.ts";
import { createHttpServer } from "../src/server.ts";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager } from "../src/tasks/index.ts";

test("a showcase requires only a name and omits empty optional data", () => {
  const { profile } = parseSubmission({
    profile: { name: "  李遥  ", headline: " ", skills: [], experience: [], projects: [{ title: "一个项目" }] },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(profile)), {
    name: "李遥", projects: [{ title: "一个项目" }], links: [],
  });
  assert.throws(() => parseSubmission({ profile: { name: "李遥", email: "invalid" } }), /邮箱/);
});

test("showcase drafts retain published content, reject stale publication and keep the fixed sample", async (t) => {
  const store = new SqliteStore();
  const app = createProfileApp(store);
  const tasks = new TaskManager(undefined, [], undefined, store);
  const handler = createChatHandler(withProfileMock(mockModel), [app.tool], {}, tasks);
  const server = createHttpServer(app.wrapChat(handler), "mock", [app.tool], tasks, undefined, undefined, {
    handleRoute: app.handleRoute,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.db.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string) => fetch(base + path);
  const post = (path: string, body: object) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const signal = AbortSignal.timeout(5000);

  const sample = await (await get("/api/profiles/sample")).json() as ProfileDetail;
  assert.equal(sample.sample, true);
  assert.deepEqual(sample.published, sampleProfile);
  assert.throws(() => app.tool.execute({ pageId: "sample", profile: sampleProfile }, signal), /固定样板/);
  assert.equal((await post("/api/profiles/sample/publish", { revision: 1 })).status, 409);

  const input = { message: profileSuggestion.prompt, requestId: "create-showcase" };
  const response = await post("/chat", input);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.toolCalls, [{ name: "submit_profile", ok: true }]);
  const pageId = result.reply.match(/\/profiles\/([a-f0-9-]+)\?preview=1/u)?.[1];
  assert.ok(pageId);
  assert.deepEqual(await (await post("/chat", input)).json(), result);
  const pathname = "/api/profiles/" + pageId;
  const draft = await (await get(pathname)).json() as ProfileDetail;
  assert.equal(draft.published, null);
  assert.equal(draft.revision, 1);
  assert.equal((await post(pathname + "/publish", { revision: 1 })).status, 200);

  const edited = { ...sampleProfile, headline: "更新后的头衔" };
  app.tool.execute({ pageId, expectedRevision: 1, profile: edited }, signal);
  assert.throws(() => app.tool.execute({ pageId, profile: sampleProfile }, signal), /须提供当前草稿版本/);
  assert.throws(() => app.tool.execute({
    pageId, expectedRevision: 1, profile: { ...sampleProfile, headline: "另一个版本" },
  }, signal), /草稿已有更新/);
  assert.equal((await post(pathname + "/publish", { revision: 1 })).status, 409);
  const pending = await (await get(pathname)).json() as ProfileDetail;
  assert.equal(pending.revision, 2);
  assert.equal(pending.status, "updated");
  assert.equal(pending.published?.headline, sampleProfile.headline);
  assert.equal(pending.draft.headline, edited.headline);

  const published = await (await post(pathname + "/publish", { revision: 2 })).json() as ProfileDetail;
  assert.equal(published.published?.headline, edited.headline);
  const list = await (await get("/api/profiles")).json();
  assert.deepEqual(list.profiles.map((item: ProfileDetail) => item.id), ["sample", pageId]);
});
