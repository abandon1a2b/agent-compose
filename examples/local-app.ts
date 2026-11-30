import { startFeishu } from "../src/channels/feishu.ts";
import { loadBusinesses } from "../src/resources/business.ts";
import { dirname } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { loadConfig } from "../src/config/index.ts";
import { Interactions } from "../src/interactions.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { createChatHandler } from "../src/chat.ts";
import { loadModel } from "../src/model.ts";
import { createHttpServer } from "../src/server.ts";
import { loadKnowledgeTool } from "../src/tools/knowledge.ts";

import { SqliteStore } from "../src/storage.ts";

const config = loadConfig(
  process.env.HARNESS_RUNTIME_CONFIG ??
    new URL("../configs/runtime.yaml", import.meta.url),
  process.env.HARNESS_APPLICATION_CONFIG ??
    new URL("../configs/applications/chat.yaml", import.meta.url),
  {},
  new URL("../configs/local.yaml", import.meta.url),
);
const { mode, model } = loadModel({
  ...process.env,
  MODEL_MAX_OUTPUT_TOKENS: String(
    config.runtime.compression.reservedOutputTokens,
  ),
});
const sqlitePath = process.env.SQLITE_PATH ?? "data/agent-compose.sqlite";
mkdirSync(dirname(sqlitePath), { recursive: true });
const tasks = new TaskManager(
  undefined,
  config.application.presets,
  {
    switching: config.application.taskSwitching.enabled,
    configVersion: config.version,
    subject: config.application.subject,
  },
  new SqliteStore(sqlitePath),
);
const tools = config.application.knowledgeFile
  ? [loadKnowledgeTool(new URL("../resource/tool/" + config.application.knowledgeFile, import.meta.url))]
  : [];
const businesses = loadBusinesses(config.application.businesses, new URL("../resource/tool/", import.meta.url));
const interactions = new Interactions(config.runtime.interaction);
const chat = createChatHandler(
    model,
    tools,
    config.runtime.compression,
    tasks,
    interactions,
    { runtime: config.runtime, application: config.application, businesses },
  );
let feishu: ReturnType<typeof startFeishu> | undefined;
const server = createHttpServer(
  chat,
  mode,
  tools,
  tasks,
  interactions,
  process.env.SERVE_DEMO_UI === "false"
    ? undefined
    : new URL("./chat-ui/", import.meta.url),
  config.runtime,
  new Map([
    ...Array.from(businesses).flatMap(([id, business]): [string, {contentType: string; read(): string}][] => [
      [`/b/${id}/suggestions.json`, { contentType: "application/json", read: () => JSON.stringify(business.suggestions ?? []) }],
      [`/b/${id}/settings`, { contentType: "text/html; charset=utf-8", read: () => readFileSync(new URL("./chat-ui/settings.html", import.meta.url), "utf8") }],
      [`/b/${id}/settings/scope.json`, { contentType: "application/json", read: () => JSON.stringify({businessName: business.name, role: business.role, taskSwitching: {enabled: false}, presets: []}) }],
    ]),
    ["/suggestions.json", {
      contentType: "application/json; charset=utf-8",
      read: () => JSON.stringify(config.application.suggestions ?? []),
    }],
    ["/settings", {
      contentType: "text/html; charset=utf-8",
      read: () => readFileSync(new URL("./chat-ui/settings.html", import.meta.url), "utf8"),
    }],
    ["/settings/scope.json", {
      contentType: "application/json; charset=utf-8",
      read: () => {
        const { role, scope, taskSwitching, presets } = config.application;
        return JSON.stringify({
          role, scope, taskSwitching,
          presets: presets.map(({ title, instructions, confirmationRequired, fields }) => ({
            title, instructions, confirmationRequired,
            fields: fields.map(({ label, required, draftBy }) => ({ label, required, draftBy })),
          })),
        });
      },
    }],
  ]),
  businesses,
  config.application.defaultBusiness,
  () => feishu ? {feishu:feishu.status()} : {},
);
const port = Number(process.env.PORT ?? 4318);
server.listen(port, "127.0.0.1", () => {
  if (config.application.feishu) feishu = startFeishu(tasks.store,config.application.feishu.businessId,chat,config.runtime.requestTimeoutMs,config.application.feishu.allowedGroupIds,config.application.feishu.allowedUserIds);
  console.log(`Agent Harness · http://127.0.0.1:${port} · model=${mode}`);
});
server.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
const shutdown = () => {
  feishu?.close();
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
