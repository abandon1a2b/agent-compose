import { isAbsolute } from "node:path";
import type { Documents } from "../resources/markdown.ts";
import { parse } from "yaml";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  validateCompressionPolicy,
  type CompressionPolicy,
} from "../compression.ts";
import type { TaskDefinition } from "../tasks/presets.ts";
export type RuntimeConfig = {
  schemaVersion: 1;
  maxModelSteps: number;
  requestTimeoutMs: number;
  interaction: {
    stopOnAwaitingUser: boolean;
    allowedKinds: string[];
    maxFormFields: number;
  };
  compression: CompressionPolicy;
};
export type BusinessConfig = {
  name: string;
  role: string;
  knowledgeDir?: string;
  documents?: Documents;
  suggestions?: { label: string; prompt: string }[];
};
export type ApplicationConfig = {
  feishu?: {businessId: string; allowedGroupIds?: string[]; allowedUserIds?: string[]};
  businesses?: Record<string, BusinessConfig>;
  defaultBusiness?: string;
  schemaVersion: 1;
  id: string;
  role: string;
  subject: { id: string; name: string };
  knowledgeFile?: string;
  summaryPrompt?: string;
  scope?: { mode: "prompt"; allowedTopics: string[]; outOfScopeReply: string };
  taskSwitching: { enabled: boolean; previousTask: "pause"; reuseDraft: "ask" };
  suggestions?: { label: string; prompt: string }[];
  presets: (TaskDefinition & {
    executor: string;
    confirmationRequired: boolean;
    instructions: string;
  })[];
};
export type ExecutorBinding = {
  requiresConfirmation: boolean;
  execute: import("../tasks/executor.ts").TaskExecutor["execute"];
};
function keys(v: any, allowed: string[], where: string) {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).some((k) => !allowed.includes(k))
  )
    throw new Error(`${where} 含未知字段或格式错误`);
}
function text(v: any, where: string) {
  if (typeof v !== "string" || !v.trim() || v.length > 12000)
    throw new Error(`${where} 必须是非空文本`);
}
function integer(v: any, min: number, max: number, where: string) {
  if (!Number.isSafeInteger(v) || v < min || v > max)
    throw new Error(`${where} 超出有效范围`);
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  }
  return value;
}
function validateSuggestions(suggestions: unknown) {
  if (suggestions !== undefined) {
    if (!Array.isArray(suggestions)) throw new Error("suggestions 必须是数组");
    for (const suggestion of suggestions) {
      keys(suggestion, ["label", "prompt"], "suggestion");
      text(suggestion.label, "suggestion.label");
      text(suggestion.prompt, "suggestion.prompt");
    }
  }
}
export function validateConfig(
  runtime: any,
  app: any,
  executors: Record<string, ExecutorBinding>,
) {
  keys(
    runtime,
    [
      "schemaVersion",
      "maxModelSteps",
      "requestTimeoutMs",
      "interaction",
      "compression",
    ],
    "runtime",
  );
  if (runtime.schemaVersion !== 1)
    throw new Error("runtime schemaVersion 必须是1");
  integer(runtime.maxModelSteps, 1, 30, "maxModelSteps");
  integer(runtime.requestTimeoutMs, 1000, 300000, "requestTimeoutMs");
  keys(
    runtime.interaction,
    ["stopOnAwaitingUser", "allowedKinds", "maxFormFields"],
    "interaction",
  );
  if (
    typeof runtime.interaction.stopOnAwaitingUser !== "boolean" ||
    !Array.isArray(runtime.interaction.allowedKinds) ||
    runtime.interaction.allowedKinds.some(
      (k: any) => !["question", "form", "confirmation"].includes(k),
    )
  )
    throw new Error("交互配置错误");
  integer(runtime.interaction.maxFormFields, 1, 6, "maxFormFields");
  if (
    new Set(runtime.interaction.allowedKinds).size !==
    runtime.interaction.allowedKinds.length
  )
    throw new Error("交互类型重复");
  keys(
    runtime.compression,
    [
      "enabled",
      "contextWindowTokens",
      "reservedOutputTokens",
      "triggerRatio",
      "targetRatio",
      "keepRecentTurns",
      "summaryMaxTokens",
    ],
    "compression",
  );
  if (typeof runtime.compression.enabled !== "boolean")
    throw new Error("compression.enabled 类型错误");
  validateCompressionPolicy(runtime.compression);
  keys(
    app,
    [
      "schemaVersion",
      "id",
      "role",
      "summaryPrompt",
      "knowledgeFile",
      "businesses",
      "feishu",
      "defaultBusiness",
      "subject",
      "scope",
      "taskSwitching",
      "suggestions",
      "presets",
    ],
    "application",
  );
  if (app.schemaVersion !== 1)
    throw new Error("application schemaVersion 必须是1");
  validateSuggestions(app.suggestions);
  if (app.businesses !== undefined) {
    if (!mapping(app.businesses)) throw new Error("businesses 必须是对象");
    const dirs = new Set<string>();
    for (const [id, business] of Object.entries(app.businesses)) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) throw new Error("业务 ID 格式错误");
      keys(business, ["name", "role", "knowledgeDir", "documents", "suggestions"], "business");
      const b = business as BusinessConfig;
      text(b.name, "business.name");
      text(b.role, "business.role");
      if (!b.documents && !b.knowledgeDir) throw new Error("业务需要配置 documents 或 knowledgeDir");
      if (b.documents !== undefined) {
        const d=b.documents;
        keys(d, ["root","files","aliases"], "documents");
        if (typeof d.root !== "string" || !isAbsolute(d.root) || !Array.isArray(d.files) || !d.files.length ||
            !d.files.every(f => typeof f === "string" && !isAbsolute(f) && !f.split(/[\\/]/).includes("..") && /\.md$/i.test(f)))
          throw new Error("documents 需要绝对根目录和 Markdown 相对文件名列表");
        if (d.aliases !== undefined && (!mapping(d.aliases) || !Object.values(d.aliases).every(v=>Array.isArray(v) && v.every(a=>typeof a==="string"))))
          throw new Error("章节别名必须是文本列表");
      }
      if (b.knowledgeDir !== undefined) {
      if (typeof b.knowledgeDir !== "string" || !/^[a-zA-Z0-9_-]+$/.test(b.knowledgeDir) || dirs.has(b.knowledgeDir.toLowerCase()))
        throw new Error("业务知识目录必须独立且为有效目录名");
      dirs.add(b.knowledgeDir.toLowerCase());
      }
      validateSuggestions(b.suggestions);
    }
  }
  if (app.feishu !== undefined) {
    keys(app.feishu, ["businessId", "allowedGroupIds", "allowedUserIds"], "feishu");
    const users = app.feishu.allowedUserIds;
    if (users !== undefined && (!Array.isArray(users) || !users.every(id => typeof id === "string" && /^ou_[a-zA-Z0-9_-]+$/.test(id))))
      throw new Error("feishu.allowedUserIds 必须是用户 open_id 列表");
    const groups = app.feishu.allowedGroupIds;
    if (groups !== undefined && (!Array.isArray(groups) || !groups.every(id => typeof id === "string" && /^oc_[a-zA-Z0-9]+$/.test(id))))
      throw new Error("feishu.allowedGroupIds 必须是群 chat_id 列表");
    if (typeof app.feishu.businessId !== "string" || !Object.hasOwn(app.businesses ?? {},app.feishu.businessId)) throw new Error("feishu.businessId 必须指向已配置业务");
  }
  if (app.defaultBusiness !== undefined && (typeof app.defaultBusiness !== "string" || !Object.hasOwn(app.businesses ?? {}, app.defaultBusiness)))
    throw new Error("defaultBusiness 必须指向已配置业务");
  text(app.id, "id");
  text(app.role, "role");
  if (app.knowledgeFile !== undefined &&
      (typeof app.knowledgeFile !== "string" || !/^[a-zA-Z0-9_-]+\.ya?ml$/.test(app.knowledgeFile)))
    throw new Error("knowledgeFile 必须是 resource/tool 下的 YAML 文件名");
  if (app.summaryPrompt !== undefined) text(app.summaryPrompt, "summaryPrompt");
  app = {subject: {id: "local", name: "本地用户"}, taskSwitching: {enabled: false, previousTask: "pause", reuseDraft: "ask"}, ...app};
  keys(app.subject, ["id", "name"], "subject");
  text(app.subject.id, "subject.id");
  text(app.subject.name, "subject.name");
  if (app.subject.id.length > 100 || app.subject.name.length > 200)
    throw new Error("主体标识超长");
  if (app.scope !== undefined) {
    keys(app.scope, ["mode", "allowedTopics", "outOfScopeReply"], "scope");
    if (app.scope.mode !== "prompt")
      throw new Error("当前仅支持 prompt 范围策略，不提供严格语义拦截保证");
    if (
      !Array.isArray(app.scope.allowedTopics) ||
      !app.scope.allowedTopics.length
    )
      throw new Error("allowedTopics 不能为空");
    app.scope.allowedTopics.forEach((t: any) => text(t, "topic"));
    text(app.scope.outOfScopeReply, "outOfScopeReply");
  }
  keys(
    app.taskSwitching,
    ["enabled", "previousTask", "reuseDraft"],
    "taskSwitching",
  );
  if (
    typeof app.taskSwitching.enabled !== "boolean" ||
    app.taskSwitching.previousTask !== "pause" ||
    app.taskSwitching.reuseDraft !== "ask"
  )
    throw new Error("当前仅支持保留旧任务、询问复用的切换策略");
  if (!Array.isArray(app.presets)) throw new Error("presets 必须是数组");
  const ids = new Set();
  for (const p of app.presets) {
    keys(
      p,
      [
        "id",
        "title",
        "fields",
        "executor",
        "instructions",
        "confirmationRequired",
      ],
      "preset",
    );
    if (
      typeof p.id !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(p.id) ||
      ids.has(p.id) ||
      [
        "start_task",
        "resume_task",
        "get_task",
        "update_draft",
        "render_interaction",
      ].includes(p.id)
    )
      throw new Error("预设ID重复、保留或非法");
    ids.add(p.id);
    text(p.title, "preset.title");
    text(p.instructions, "instructions");
    const binding = Object.hasOwn(executors, p.executor)
      ? executors[p.executor]
      : undefined;
    if (
      !binding ||
      typeof binding.execute !== "function" ||
      typeof binding.requiresConfirmation !== "boolean"
    )
      throw new Error(`未注册执行器 ${p.executor}`);
    if (
      typeof p.confirmationRequired !== "boolean" ||
      (binding.requiresConfirmation && !p.confirmationRequired)
    )
      throw new Error("配置不能取消执行器要求的授权约束");
    if (
      p.confirmationRequired &&
      !runtime.interaction.allowedKinds.includes("confirmation")
    )
      throw new Error("需确认的任务缺少confirmation交互");
    if (!Array.isArray(p.fields) || p.fields.length > 30)
      throw new Error("字段列表错误");
    const names = new Set();
    for (const f of p.fields) {
      keys(
        f,
        [
          "name",
          "label",
          "kind",
          "required",
          "draftBy",
          "maxLength",
          "min",
          "max",
          "maxItems",
        ],
        "field",
      );
      if (
        typeof f.name !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(f.name) ||
        ["constructor", "prototype"].includes(f.name) ||
        names.has(f.name)
      )
        throw new Error("字段名错误");
      names.add(f.name);
      text(f.label, "field.label");
      if (
        !["text", "textarea", "number", "url-list"].includes(f.kind) ||
        (f.draftBy !== undefined && !["assistant", "user"].includes(f.draftBy)) ||
        (f.required !== undefined && typeof f.required !== "boolean")
      )
        throw new Error("字段类型错误");
      if (f.maxLength !== undefined)
        integer(f.maxLength, 1, 12000, "maxLength");
      if (f.maxItems !== undefined) integer(f.maxItems, 1, 20, "maxItems");
      for (const k of ["min", "max"])
        if (
          f[k] !== undefined &&
          (f.kind !== "number" ||
            typeof f[k] !== "number" ||
            !Number.isFinite(f[k]))
        )
          throw new Error("数值范围错误");
      if (f.min !== undefined && f.max !== undefined && f.min > f.max)
        throw new Error("数值范围错误");
    }
  }
  const version = createHash("sha256")
    .update(JSON.stringify({ runtime, app }))
    .digest("hex")
    .slice(0, 16);
  return freeze({
    runtime: structuredClone(runtime) as RuntimeConfig,
    application: structuredClone(app) as ApplicationConfig,
    version,
  });
}
function mapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function overlay(base: unknown, patch: unknown): unknown {
  if (!mapping(base) || !mapping(patch)) return patch;
  return {
    ...base,
    ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [
      key, overlay(Object.hasOwn(base, key) ? base[key] : undefined, value),
    ])),
  };
}

export function loadConfig(
  runtimePath: string | URL,
  applicationPath: string | URL,
  executors: Record<string, ExecutorBinding>,
  localPath?: string | URL,
) {
  let runtime = parse(readFileSync(runtimePath, "utf8"));
  let application = parse(readFileSync(applicationPath, "utf8"));
  if (localPath) {
    let contents: string | undefined;
    try {
      contents = readFileSync(localPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (contents !== undefined) {
      const patch = parse(contents);
      keys(patch, ["runtime", "application", "defaultBusiness", "businesses"], "local");
      if (Object.hasOwn(patch, "runtime")) runtime = overlay(runtime, patch.runtime);
      if (Object.hasOwn(patch, "application")) application = overlay(application, patch.application);
      for (const key of ["businesses", "defaultBusiness"]) {
        if (Object.hasOwn(patch, key)) application = overlay(application, { [key]: patch[key] });
      }
    }
  }
  return validateConfig(runtime, application, executors);
}
