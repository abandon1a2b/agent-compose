import { createHash, randomUUID } from "node:crypto";
import { SqliteStore } from "../storage.ts";
import { HttpError, type Tool } from "../types.ts";
import { TaskExecutionRejected } from "./executor.ts";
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
import {
  createPresetRegistry,
  type TaskDefinition,
  type Preset,
  type Draft,
} from "./presets.ts";
import { snapshotTasks, type TaskState } from "./state.ts";
export type { Preset, Draft } from "./presets.ts";
export type Task = {
  id: string;
  sessionId: string;
  preset: Preset;
  subject: { id: string; name: string };
  version: number;
  configVersion: string;
  presetVersion?: string;
  draft: Draft;
  missing: string[];
  status:
    | "collecting"
    | "awaiting_confirmation"
    | "approved"
    | "executing"
    | "succeeded"
    | "failed"
    | "execution_unknown"
    | "cancelled"
    | "paused"
    | "ready";
  execution: ExecutionTarget;
  requiresConfirmation: boolean;
  result?: ExecutionResult;
  error?: string;
};
export class TaskManager {
  readonly store: SqliteStore;
  private inFlight = new Map<string, Promise<Task>>();
  private executor: TaskExecutor;
  private registry: ReturnType<typeof createPresetRegistry>;
  private state: TaskState;
  private formPatch?: { taskId: string; values: Draft };
  private presetVersions = new Map<Preset, string>();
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
    state?: TaskState,
  ) {
    this.store = store;
    this.state = state ?? store;
    this.registry = createPresetRegistry(structuredClone(definitions));
    this.policy = policy;
    this.executor = executor;
    for (const d of definitions) {
      if (
        d.confirmationRequired === false &&
        this.executor.requiresConfirmation?.(d.id) !== false
      )
        throw new Error("配置不能降低执行器确认要求");
      const fields = [...d.fields].sort((a, b) => a.name.localeCompare(b.name)).map((field) => [
        field.name, field.kind, field.required ?? false,
        field.maxLength, field.min, field.max, field.maxItems,
        ...(field.optionsKey ? [field.optionsKey] : []),
      ]);
      this.presetVersions.set(d.id, createHash("sha256").update(JSON.stringify([
        "task-preset-v1", d.id, d.executor, executor.protocolVersion, this.requiresConfirmation(d.id), fields,
      ])).digest("hex"));
    }
  }
  forTurn(sessionId: string) {
    const snapshot = snapshotTasks(this.store, sessionId);
    return {
      tasks: new TaskManager(this.executor, this.definitions, this.policy, this.store, snapshot.state),
      commit: snapshot.commit,
    };
  }
  private requiresConfirmation(preset: Preset) {
    return this.registry.getPreset(preset).confirmationRequired !== false ||
      this.executor.requiresConfirmation?.(preset) !== false;
  }
  private supports(task: Task) {
    const version = this.presetVersions.get(task.preset);
    return version !== undefined && (task.presetVersion === undefined
      ? task.configVersion === this.policy.configVersion &&
        task.requiresConfirmation === this.requiresConfirmation(task.preset)
      : task.presetVersion === version);
  }
  private restore(data: string): Task {
    const task = JSON.parse(data) as Task;
    if (!this.supports(task))
      throw new HttpError(409, "当前配置与已保存的任务不兼容", "task_config_incompatible");
    if (task.presetVersion === undefined) {
      try {
        this.registry.parsePatch(task.draft, task.preset);
      } catch {
        throw new HttpError(409, "旧草稿与当前任务字段不兼容", "task_config_incompatible");
      }
      task.presetVersion = this.presetVersions.get(task.preset);
      if (task.status === "failed" && task.requiresConfirmation) {
        task.status = "execution_unknown";
        task.error = "旧任务的执行结果待核对，请先查看下游结果";
      }
    }
    return task;
  }
  ensure(sessionId: string, preset?: Preset): Task | undefined {
    if (!preset) return this.forSession(sessionId);
    return this.state.transaction(() => {
      const existing = this.forSession(sessionId);
      if (existing && existing.preset !== preset) {
        if (!this.policy.switching) throw new HttpError(409, "切换任务类型请新建对话");
        this.pauseCurrent(sessionId);
      }
      return existing?.preset === preset ? existing : this.createTask(sessionId, preset);
    });
  }
  private createTask(sessionId: string, preset: Preset): Task {
    this.registry.getPreset(preset);
    const t: Task = {
      execution: structuredClone(
        this.executor.target ?? { label: "已注册执行器" },
      ),
      requiresConfirmation: this.requiresConfirmation(preset),
      id: randomUUID(),
      sessionId,
      preset,
      subject: structuredClone(
        this.policy.subject ?? { id: "demo", name: "演示主体" },
      ),
      version: 0,
      configVersion: this.policy.configVersion,
      presetVersion: this.presetVersions.get(preset),
      draft: {},
      missing: [],
      status: "collecting",
    };
    t.missing = this.registry.missingFields(t.draft, preset);
    if (!t.missing.length)
      t.status = t.requiresConfirmation ? "awaiting_confirmation" : "ready";
    this.state.insertTask(t);
    this.state.setCurrentTask(sessionId, t.id);
    return t;
  }
  private pauseCurrent(sessionId: string) {
    const previous = this.forSession(sessionId);
    if (!previous) return;
    if (["approved", "executing"].includes(previous.status))
      throw new HttpError(409, "当前任务正在执行，待结果确认后再切换");
    if (!["succeeded", "cancelled", "paused", "execution_unknown"].includes(previous.status)) {
      previous.status = "paused";
      previous.version++;
      this.state.saveTask(previous);
    }
  }
  start(sessionId: string, preset: Preset): Task {
    if (!this.policy.switching) throw new HttpError(409, "任务切换未启用");
    this.registry.getPreset(preset);
    return this.state.transaction(() => {
      this.pauseCurrent(sessionId);
      return this.createTask(sessionId, preset);
    });
  }
  resume(sessionId: string, taskId: string) {
    if (!this.policy.switching) throw new HttpError(409, "任务切换未启用");
    return this.state.transaction(() => {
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
      this.state.saveTask(task);
      this.state.setCurrentTask(sessionId, task.id);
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
    return this.state.taskRows(sessionId)
      .map((row) => JSON.parse(row.data) as Task)
      .filter((task) => this.supports(task))
      .map((t) => ({ id: t.id, preset: t.preset, status: t.status }));
  }
  forSession(sessionId: string) {
    const row = this.state.taskRows(sessionId).find((row) => row.is_current);
    return row && this.restore(row.data);
  }
  get(id: string, sessionId: string) {
    const row = this.state.taskRows(sessionId).find((row) => row.id === id);
    if (!row) throw new HttpError(404, "任务不存在");
    return this.restore(row.data);
  }
  missingUserFields(task: Task) {
    return this.registry.missingDefinitions(task.draft, task.preset)
      .filter((field) => field.draftBy !== "assistant");
  }
  applyFormPatch(task: Task, patch: Record<string, unknown>) {
    if (this.state === this.store) throw new Error("表单草稿只能写入本轮任务快照");
    const allowed = new Set(this.missingUserFields(task).map(({ name }) => name));
    if (Object.keys(patch).some((name) => !allowed.has(name)))
      throw new HttpError(409, "表单字段与当前待补项不匹配", "stale_interaction");
    const updated = this.update(task.id, task.sessionId, task.version, patch);
    const values = Object.fromEntries(Object.keys(patch).map((name) => [name, updated.draft[name]]));
    this.formPatch = { taskId: task.id, values };
    return { task: updated, values };
  }
  update(id: string, sessionId: string, version: number, patch: unknown) {
    return this.state.transaction(() => {
      const task = this.get(id, sessionId);
      if (task.version !== version)
        throw new HttpError(409, "草稿版本已变更，请刷新预览");
      if (!["collecting", "awaiting_confirmation", "ready", "failed"].includes(task.status))
        throw new HttpError(409, "当前任务不能修改");
      const changes = this.registry.parsePatch(patch, task.preset);
      if (this.formPatch?.taskId === id) {
        for (const [name, value] of Object.entries(this.formPatch.values)) {
          if (!Object.hasOwn(changes, name)) continue;
          if (JSON.stringify(changes[name]) !== JSON.stringify(value))
            throw new HttpError(409, "保留本次表单已保存的字段");
          delete changes[name];
        }
        if (!Object.keys(changes).length) return task;
      }
      task.draft = { ...task.draft, ...changes };
      task.version++;
      task.missing = this.registry.missingFields(task.draft, task.preset);
      task.status = task.missing.length
        ? "collecting"
        : task.requiresConfirmation ? "awaiting_confirmation" : "ready";
      delete task.error;
      delete task.result;
      this.state.saveTask(task);
      return task;
    });
  }
  cancel(id: string, sessionId: string) {
    return this.state.transaction(() => {
      const task = this.get(id, sessionId);
      if (["approved", "executing", "execution_unknown", "succeeded"].includes(task.status))
        throw new HttpError(409, "执行中、结果待核对或已完成的任务不能取消");
      task.status = "cancelled";
      this.state.saveTask(task);
      return task;
    });
  }
  async confirm(id: string, sessionId: string, version: number): Promise<Task> {
    if (this.state !== this.store)
      throw new HttpError(409, "请在回合之外确认已保存的草稿");
    return this.execute(id, sessionId, version);
  }
  async executeTask(id: string, sessionId: string): Promise<Task> {
    return this.execute(id, sessionId);
  }
  private async execute(id: string, sessionId: string, confirmedVersion?: number): Promise<Task> {
    const current = this.get(id, sessionId);
    if (confirmedVersion !== undefined && current.version !== confirmedVersion)
      throw new HttpError(409, "确认的草稿版本已过期，请重新查看预览");
    if (current.status === "succeeded" || current.status === "execution_unknown") return current;
    if (current.requiresConfirmation && confirmedVersion === undefined)
      throw new HttpError(409, "需要用户在页面确认当前版本，模型不能代替用户授权");
    const running = this.inFlight.get(id);
    if (running) return running;

    const claimed = this.state.transaction(() => {
      const task = this.get(id, sessionId);
      if (confirmedVersion !== undefined && task.version !== confirmedVersion)
        throw new HttpError(409, "确认的草稿版本已过期，请重新查看预览");
      if (task.status === "succeeded" || task.status === "execution_unknown") return task;
      if (task.status === "executing")
        throw new HttpError(409, "执行正在进行或结果待核对，请先查看下游结果", "execution_pending");
      const allowed = confirmedVersion !== undefined
        ? ["awaiting_confirmation", "failed", "approved"]
        : ["ready", "failed"];
      if (!allowed.includes(task.status))
        throw new HttpError(409, "草稿未准备好或任务已取消");
      if (this.registry.missingFields(task.draft, task.preset).length)
        throw new HttpError(409, "必填信息不完整");
      task.status = "executing";
      delete task.error;
      this.state.saveTask(task);
      return task;
    });
    if (claimed.status !== "executing") return claimed;
    const execution = this.runExecution(claimed);
    this.inFlight.set(id, execution);
    try {
      return await execution;
    } finally {
      this.inFlight.delete(id);
    }
  }
  private async runExecution(task: Task) {
    try {
      const result = await this.executor.execute(
        task.preset,
        structuredClone(task.draft),
        structuredClone(task.subject),
        `${task.id}:${task.version}:${task.subject.id}`,
      );
      task.result = JSON.parse(JSON.stringify(result)) as ExecutionResult;
      task.status = "succeeded";
    } catch (error) {
      if (!task.requiresConfirmation || error instanceof TaskExecutionRejected) {
        task.status = "failed";
        task.error = error instanceof TaskExecutionRejected ? error.message : "只读执行失败，可以重试";
      } else {
        task.status = "execution_unknown";
        task.error = "执行结果待核对，请先查看下游结果";
      }
    }
    const finish = () => this.state.transaction(() => {
      const current = this.get(task.id, task.sessionId);
      if (current.version === task.version && current.status === task.status) return current;
      if (current.version !== task.version || current.status !== "executing")
        throw new HttpError(409, "执行状态已变更");
      this.state.saveTask(task);
      return task;
    });
    try {
      return finish();
    } catch {
      return finish();
    }
  }
  instructions(task: Task) {
    const preset = this.registry.getPreset(task.preset);
    const fields = preset.fields
      .map(
        (field) =>
          field.name + "（" + field.label + "）" +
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
