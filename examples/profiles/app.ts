import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json, readJsonObject } from "../../src/server.ts";
import type { SqliteStore } from "../../src/storage.ts";
import { HttpError, type ChatHandler, type Model, type Tool } from "../../src/types.ts";
import { parseSubmission, profileSchema, sampleAvatarPath, sampleProfile } from "./content.ts";
import { createProfileStore } from "./store.ts";

const demoPrompt = "用示例资料创建个人展示页";
export const profileSuggestion = { label: "用示例资料创建展示页", prompt: demoPrompt };
export const profileInstructions =
  "用户要创建个人展示页时，收集姓名，并按已知资料整理简介、头衔、所在地、当前状态、技能、项目、经历和联系方式。姓名是唯一必填项，用户没有提供的可选资料直接省略，不编造个人事实、邮箱或网址，除非用户明确要求示例。" +
  "资料齐全后调用 submit_profile；更新已有页面时随完整资料一起传该页面的 pageId 和已知的草稿版本 expectedRevision。收到工具结果后在回复中原样给出 previewPath，说明用户可打开预览并确认发布。";

export function createProfileApp(store: SqliteStore, uiRoot?: URL) {
  const profiles = createProfileStore(store);
  const creation = new AsyncLocalStorage<string>();
  const tool: Tool = {
    name: "submit_profile",
    description: "提交完整的个人展示页资料为草稿。新建时省略 pageId，修改已有页面时传已有的 pageId。返回预览地址和草稿版本，由用户在预览页确认发布。",
    parameters: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "已有展示页的 ID，仅更新时传入" },
        expectedRevision: { type: "integer", minimum: 1, description: "更新时必填，填写已知的当前草稿版本" },
        profile: profileSchema,
      },
      required: ["profile"],
      additionalProperties: false,
    },
    execute(input, signal) {
      signal.throwIfAborted();
      const { pageId, expectedRevision, profile } = parseSubmission(input);
      const { id, revision, status } = profiles.submit(
        profile, pageId, creation.getStore() ?? randomUUID(), expectedRevision,
      );
      return { pageId: id, revision, status, previewPath: `/profiles/${id}?preview=1` };
    },
  };

  return {
    tool,
    wrapChat(chat: ChatHandler): ChatHandler {
      return (input, signal, emit) => creation.run(
        input.requestId === undefined ? `turn:${randomUUID()}` : `request:${input.requestId}`,
        () => chat(input, signal, emit),
      );
    },
    async handleRoute(request: IncomingMessage, response: ServerResponse, url: URL) {
      const path = url.pathname;
      if (uiRoot && request.method === "GET" && path === sampleAvatarPath) {
        const body = readFileSync(new URL("profile-sample.jpg", uiRoot));
        response.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-cache" });
        response.end(body);
        return true;
      }
      const apiRoute = /^\/api\/profiles\/([a-zA-Z0-9-]+)(\/publish)?$/.exec(path);
      if (path === "/api/profiles" || apiRoute) {
        response.setHeader("cache-control", "no-store");
        if (path === "/api/profiles" && request.method === "GET") {
          json(response, 200, { profiles: profiles.list() });
        } else if (apiRoute && !apiRoute[2] && request.method === "GET") {
          json(response, 200, profiles.get(apiRoute[1]));
        } else if (apiRoute?.[2] && request.method === "POST") {
          const body = await readJsonObject(request);
          const revision = body.revision;
          if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
            throw new HttpError(400, "草稿版本无效");
          json(response, 200, profiles.publish(apiRoute[1], revision));
        } else {
          throw new HttpError(404, "接口不存在");
        }
        return true;
      }
      if (uiRoot && request.method === "GET" && /^\/profiles(?:\/[a-zA-Z0-9-]+)?\/?$/.test(path)) {
        const body = readFileSync(new URL("index.html", uiRoot));
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
        response.end(body);
        return true;
      }
      return false;
    },
  };
}

export function withProfileMock(model: Model): Model {
  return {
    async complete(messages, tools, signal, options) {
      const last = messages.at(-1);
      const demo = last?.role === "user" && last.content === demoPrompt;
      const selected = last?.role === "tool" && messages.at(-3)?.content === demoPrompt &&
        messages.at(-2)?.toolCalls?.some(({ id, name }) => id === last.toolCallId && name === "select_tools");
      if ((demo || selected) && tools.some(({ name }) => name === "submit_profile")) {
        return {
          role: "assistant", content: "",
          toolCalls: [{ id: randomUUID(), name: "submit_profile", arguments: JSON.stringify({ profile: sampleProfile }) }],
        };
      }
      if (demo && tools.some(({ name }) => name === "select_tools")) return {
        role: "assistant", content: "",
        toolCalls: [{ id: randomUUID(), name: "select_tools", arguments: '{"tools":["submit_profile"]}' }],
      };
      if (last?.role === "tool" && messages.at(-2)?.toolCalls?.some(
        ({ id, name }) => id === last.toolCallId && name === "submit_profile",
      )) {
        const result = JSON.parse(last.content);
        if (result.ok && result.value.previewPath)
          return { role: "assistant", content: `示例资料已保存为草稿。打开 ${result.value.previewPath} 预览并确认发布。` };
      }
      return model.complete(messages, tools, signal, options);
    },
  };
}
