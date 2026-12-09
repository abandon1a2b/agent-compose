import { dirname } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { loadConfig } from "../src/config/index.ts";
import { Interactions } from "../src/interactions.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { createChatHandler } from "../src/chat.ts";
import { loadModel } from "../src/model.ts";
import { createHttpServer } from "../src/server.ts";
import { SqliteStore } from "../src/storage.ts";
import { getCurrentTime } from "../src/tools/current-time.ts";
import { withCurrentTimeMock } from "./current-time-mock.ts";
import { buildHarnessInventory } from "./harness-inventory.ts";
import { createProfileApp, profileInstructions, profileSuggestion, withProfileMock } from "./profiles/app.ts";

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
const store = new SqliteStore(sqlitePath);
const uiRoot = new URL("./chat-ui/dist/", import.meta.url);
const serveUi = process.env.SERVE_DEMO_UI !== "false";
const profiles = createProfileApp(store, serveUi ? uiRoot : undefined);
const demoProfiles = config.application.id === "chat";
const app = demoProfiles
  ? { ...config.application, role: config.application.role + "\n" + profileInstructions }
  : config.application;
const tasks = new TaskManager(
  undefined,
  app.presets,
  {
    switching: app.taskSwitching.enabled,
    configVersion: config.version,
    subject: app.subject,
  },
  store,
);
const tools = demoProfiles ? [profiles.tool] : [];
const commonTools = [getCurrentTime];
const interactions = new Interactions(config.runtime.interaction);
const chatModel = mode === "mock" ? withCurrentTimeMock(model) : model;
const chat = createChatHandler(
  mode === "mock" && demoProfiles ? withProfileMock(chatModel) : chatModel,
  tools,
  config.runtime.compression,
  tasks,
  interactions,
  { runtime: config.runtime, application: app, commonTools },
);
let inventoryJson: string | undefined;
const server = createHttpServer(
  profiles.wrapChat(chat),
  mode,
  tools,
  tasks,
  interactions,
  serveUi ? uiRoot : undefined,
  { ...config.runtime, commonTools, handleRoute: profiles.handleRoute },
  new Map([
    ["/harness", {
      contentType: "text/html; charset=utf-8",
      read: () => readFileSync(new URL("index.html", uiRoot), "utf8"),
    }],
    ["/harness/inventory.json", {
      contentType: "application/json; charset=utf-8",
      read: () => inventoryJson ??= JSON.stringify(
        buildHarnessInventory(app, config.runtime, config.version, tools, interactions, commonTools),
      ),
    }],
    ["/suggestions.json", {
      contentType: "application/json; charset=utf-8",
      read: () => JSON.stringify([
        ...(app.suggestions ?? []),
        ...(demoProfiles ? [profileSuggestion] : []),
      ]),
    }],
    ["/settings", {
      contentType: "text/html; charset=utf-8",
      read: () => readFileSync(new URL("index.html", uiRoot), "utf8"),
    }],
    ["/settings/scope.json", {
      contentType: "application/json; charset=utf-8",
      read: () => {
        const { role, scope, taskSwitching, presets } = app;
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
);
const port = Number(process.env.PORT ?? 4318);
server.listen(port, "127.0.0.1", () => {
  console.log(`Agent Harness · http://127.0.0.1:${port} · model=${mode}`);
});
server.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
const shutdown = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
