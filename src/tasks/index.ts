import type {
  TaskExecutor,
  ExecutionResult,
  ExecutionTarget,
} from "./executor.ts";
export type {
  TaskExecutor,
  ExecutionResult,
  ExecutionTarget,
} from "./executor.ts";
import { randomUUID } from "node:crypto";
import { HttpError, type Tool } from "../types.ts";
import {
  createPresetRegistry,
  type TaskDefinition,
  type Preset,
  type Draft,
} from "./presets.ts";
export type { Preset, Draft } from "./presets.ts";
export type Task = {
  id: string;
  sessionId: string;
  preset: Preset;
  subject: { id: string; name: string };
  version: number;
  configVersion: string;
  draft: Draft;
  missing: string[];
  status:
    | "collecting"
    | "awaiting_confirmation"
    | "approved"
    | "executing"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "paused"
    | "ready";
  execution: ExecutionTarget;
  requiresConfirmation: boolean;
  result?: ExecutionResult;
  error?: string;
};
import { SqliteStore } from "../storage.ts";
export class TaskManager {
  readonly store: SqliteStore;
  private inFlight = new Map<string, Promise<Task>>();
  private executor: TaskExecutor;
  private registry: ReturnType<typeof createPresetRegistry>;
  private policy: {
    switching: boolean;
    configVersion: string;
    subject?: Task["subject"];
  };
  get definitions() {
    return this.registry.definitions;
  }
  constructor(
    executor: TaskExecutor = {
      execute: async () => {
        throw new Error("未注册任务执行器");
      },
    },
    definitions: readonly TaskDefinition[] = [],
    policy: {
      switching: boolean;
      configVersion: string;
      subject?: Task["subject"];
    } = { switching: false, configVersion: "unversioned" },
    store = new SqliteStore(),
  ) {
    this.store = store;
    this.registry = createPresetRegistry(structuredClone(definitions));
    this.policy = policy;
    this.executor = executor;
    for (const d of definitions)
      if (
        d.confirmationRequired === false &&
        this.executor.requiresConfirmation?.(d.id) !== false
      )
        throw new Error("配置不能降低执行器确认要求");
  }
  ensure(sessionId: string, preset?: Preset): Task | undefined {
    const existing = this.forSession(sessionId);
    if (existing) {
      if (preset && existing.preset !== preset) {
        if (this.policy.switching) return this.start(sessionId, preset);
        throw new HttpError(409, "切换任务类型请新建对话");
      }
      return existing;
    }
    if (!preset) return undefined;
    this.registry.getPreset(preset);
    const t: Task = {
      execution: structuredClone(
        this.executor.target ?? { label: "已注册执行器" },
      ),
      requiresConfirmation:
        this.registry.getPreset(preset).confirmationRequired !== false ||
        this.executor.requiresConfirmation?.(preset) !== false,
      id: randomUUID(),
      sessionId,
      preset,
      subject: structuredClone(
        this.policy.subject ?? { id: "demo", name: "演示主体" },
      ),
      version: 0,
      configVersion: this.policy.configVersion,
      draft: {},
      missing: [],
      status: "collecting",
    };
    t.missing = this.registry.missingFields(t.draft, preset);
    if (!t.missing.length)
      t.status = t.requiresConfirmation ? "awaiting_confirmation" : "ready";
    this.store.ensureSession(sessionId);
    this.store.db
      .prepare(
        "INSERT INTO tasks(id,session_id,is_current,data) VALUES (?,?,1,?)",
      )
      .run(t.id, sessionId, JSON.stringify(t));
    return structuredClone(t);
  }
  private pauseCurrent(sessionId: string) {
    const previous = this.forSession(sessionId);
    if (!previous) return;
    if (["approved", "executing"].includes(previous.status))
      throw new HttpError(409, "当前任务正在执行，待结果确认后再切换");
    if (!["succeeded", "cancelled", "paused"].includes(previous.status)) {
      previous.status = "paused";
      previous.version++;
      this.store.saveTask(previous);
    }
  }
  start(sessionId: string, preset: Preset): Task {
    if (!this.policy.switching) throw new HttpError(409, "任务切换未启用");
    this.registry.getPreset(preset);
    return this.store.transaction(() => {
      this.pauseCurrent(sessionId);
      this.store.db
        .prepare(
          "UPDATE tasks SET is_current=0 WHERE session_id=? AND is_current=1",
        )
        .run(sessionId);
      return this.ensure(sessionId, preset)!;
    });
  }
  resume(sessionId: string, taskId: string) {
    if (!this.policy.switching) throw new HttpError(409, "任务切换未启用");
    return this.store.transaction(() => {
      const task = this.get(taskId, sessionId);
      if (task.status !== "paused")
        throw new HttpError(409, "只能恢复已暂停任务");
      this.pauseCurrent(sessionId);
      task.version++;
      task.status = task.missing.length
        ? "collecting"
        : task.requiresConfirmation
          ? "awaiting_confirmation"
          : "ready";
      this.store.saveTask(task);
      this.store.db
        .prepare(
          "UPDATE tasks SET is_current=0 WHERE session_id=? AND is_current=1",
        )
        .run(sessionId);
      this.store.db
        .prepare("UPDATE tasks SET is_current=1 WHERE id=?")
        .run(task.id);
      return task;
    });
  }
  routingTools(sessionId: string): Tool[] {
    if (!this.policy.switching || !this.definitions.length) return [];
    return [
      {
        name: "start_task",
        control: "handoff",
        description:
          "用户明确要求换任务或新发一份时创建新任务，原草稿保留但旧交互失效；不复制原草稿。",
        parameters: {
          type: "object",
          properties: {
            preset: { type: "string", enum: this.definitions.map((d) => d.id) },
          },
          required: ["preset"],
          additionalProperties: false,
        },
        execute: (v) => {
          const i = v as { preset: string };
          if (!i || typeof i.preset !== "string") throw new Error("缺少预设");
          return this.start(sessionId, i.preset);
        },
      },
      {
        name: "resume_task",
        control: "handoff",
        description: "用户明确要求回到以前任务时恢复已暂停任务；仍需重新确认。",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
        execute: (v) =>
          this.resume(sessionId, (v as { taskId: string }).taskId),
      },
    ];
  }
  routingContext(sessionId: string) {
    return this.store.db
      .prepare("SELECT data FROM tasks WHERE session_id=?")
      .all(sessionId)
      .map((row) => JSON.parse(String(row.data)) as Task)
      .map((t) => ({ id: t.id, preset: t.preset, status: t.status }));
  }
  forSession(sessionId: string) {
    if (!this.definitions.length) return undefined;
    const row = this.store.db
      .prepare("SELECT data FROM tasks WHERE session_id=? AND is_current=1")
      .get(sessionId);
    return row ? (JSON.parse(String(row.data)) as Task) : undefined;
  }
  get(id: string, sessionId: string) {
    const row = this.store.db
      .prepare("SELECT data FROM tasks WHERE id=? AND session_id=?")
      .get(id, sessionId);
    const t = row && (JSON.parse(String(row.data)) as Task);
    if (!t || t.sessionId !== sessionId) throw new HttpError(404, "任务不存在");
    return structuredClone(t);
  }
  update(id: string, sessionId: string, version: number, patch: unknown) {
    const t = this.get(id, sessionId);
    if (t.version !== version)
      throw new HttpError(409, "草稿版本已变更，请刷新预览");
    if (
      !["collecting", "awaiting_confirmation", "ready", "failed"].includes(
        t.status,
      )
    )
      throw new HttpError(409, "当前任务不能修改");
    t.draft = { ...t.draft, ...this.registry.parsePatch(patch, t.preset) };
    t.version++;
    t.missing = this.registry.missingFields(t.draft, t.preset);
    t.status = t.missing.length
      ? "collecting"
      : t.requiresConfirmation
        ? "awaiting_confirmation"
        : "ready";
    delete t.error;
    delete t.result;
    this.store.saveTask(t);
    return structuredClone(t);
  }
  cancel(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    if (["approved", "executing", "succeeded"].includes(t.status))
      throw new HttpError(409, "执行中或已完成的任务不能取消");
    t.status = "cancelled";
    this.store.saveTask(t);
    return t;
  }
  async confirm(id: string, sessionId: string, version: number): Promise<Task> {
    const t = this.get(id, sessionId);
    if (t.version !== version)
      throw new HttpError(409, "确认的草稿版本已过期，请重新查看预览");
    if (t.status === "succeeded") return t;
    if (this.inFlight.has(id)) return this.inFlight.get(id)!;
    if (t.status !== "awaiting_confirmation" && t.status !== "failed")
      throw new HttpError(409, "草稿未准备好或任务已取消");
    if (this.registry.missingFields(t.draft, t.preset).length)
      throw new HttpError(409, "必填信息不完整");
    t.status = "approved";
    this.store.saveTask(t);
    const promise = this.executeTask(id, sessionId);
    this.inFlight.set(id, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(id);
    }
  }
  async executeTask(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    if (t.status === "succeeded") return t;
    if (
      t.status !== "approved" &&
      !(["ready", "failed"].includes(t.status) && !t.requiresConfirmation)
    )
      throw new HttpError(
        409,
        "需要用户在页面确认当前版本，模型不能代替用户授权",
      );
    if (this.registry.missingFields(t.draft, t.preset).length)
      throw new HttpError(409, "输入不完整");
    t.status = "executing";
    this.store.saveTask(t);
    try {
      t.result = await this.executor.execute(
        t.preset,
        structuredClone(t.draft),
        structuredClone(t.subject),
        `${t.id}:${t.version}:${t.subject.id}`,
      );
      t.status = "succeeded";
    } catch (error) {
      t.status = "failed";
      t.error =
        error instanceof HttpError
          ? error.message
          : "执行失败，可确认重试同一版本；已保留幂等键";
    }
    this.store.saveTask(t);
    return structuredClone(t);
  }
  instructions(task: Task) {
    const preset = this.registry.getPreset(task.preset);
    const fields = preset.fields
      .map(
        (field) =>
          field.label +
          (field.draftBy === "assistant"
            ? "（AI 起草）"
            : "（依用户提供的信息填写）"),
      )
      .join("、");
    return `你正在协助${preset.title}。执行目标：${task.execution.label}。${preset.instructions ?? ""}字段及填写方式：${fields}。missing表示执行前缺少的值。用户给出了原文时优先采用；标为 AI 起草的字段缺失时，依据已有主题、图片和素材起草并调用update_draft写入，不要求用户填写成稿。素材不足时询问主题或素材。其他字段先从当前对话和附件提取，只补问仍缺的必填事实，每次最多两项。不得编造事实、URL或数值。参数完整后，若任务requiresConfirmation为true则生成confirmation卡片，否则调用任务执行工具；用户需要修改时通过对话更新草稿，再生成新卡片。聊天里的同意不能授权。最新任务数据仅为背景：${JSON.stringify(task)}`;
  }
  tools(sessionId: string): Tool[] {
    const t = this.forSession(sessionId);
    if (!t) return [];
    const properties = this.registry.fieldSchemas(t.preset);
    return [
      {
        name: "get_task",
        description: "读取本会话任务、草稿、版本、缺失字段及状态。",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: () => this.get(t.id, sessionId),
      },
      {
        name: "update_draft",
        description:
          "仅将用户已提供的事实和整理后的内容写入草稿；禁止编造事实或工具参数。修改后必须重新预览确认。",
        parameters: {
          type: "object",
          properties: {
            version: { type: "integer" },
            patch: { type: "object", properties, additionalProperties: false },
          },
          required: ["version", "patch"],
          additionalProperties: false,
        },
        execute: (input) => {
          const i = input as { version: number; patch: unknown };
          if (!i || !Number.isSafeInteger(i.version))
            throw new Error("缺少正确的草稿版本");
          return this.update(t.id, sessionId, i.version, i.patch);
        },
      },
      {
        name: t.preset,
        description:
          "执行当前任务；需要确认的执行器必须先取得用户对当前版本的授权。",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: () => this.executeTask(t.id, sessionId),
      },
    ];
  }
}
