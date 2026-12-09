import {
  parseFields,
  validateValues,
  formFieldSchema,
  FormValidationError,
  optionKeyPattern,
  type FormField,
  type FormOption,
  type FormOptionProvider,
} from "./form-interaction.ts";
import type { ChatHandler, ChatOutput, ChatEvent } from "./types.ts";
import { randomUUID } from "node:crypto";
import { HttpError, type Tool } from "./types.ts";
import type { Task, TaskManager } from "./tasks/index.ts";
export type Card = {
  id: string;
  kind: "question" | "confirmation" | "form";
  title: string;
  options?: string[];
  fields?: FormField[];
  submitLabel?: string;
  values?: Record<string, unknown>;
  taskId?: string;
  version?: number;
  taskForm?: true;
  snapshot?: unknown;
  result?: import("./tasks/index.ts").Task["result"];
  executionStatus?: "executing" | "execution_unknown";
  status: "pending" | "completed";
};
type InteractionPolicy = {
  allowedKinds: string[];
  maxFormFields: number;
  formsRequireTask?: boolean;
};
export const INTERACTION_KINDS = ["question", "form", "confirmation"] as const;

export function interactionRules(policy: InteractionPolicy) {
  const rules = [
    "交互由模型调用render_interaction生成。不得生成HTML、脚本、URL动作或假按钮，不编造事实默认值；用户提交信息不是执行授权。",
  ];
  if (policy.allowedKinds.includes("form"))
    rules.push(
      `先从对话和附件提取已知信息，起草能处理的字段并写入草稿，再按最新 missing 决定。任务仅剩少量适合填写的用户必填项（不超过 ${policy.maxFormFields} 项）时才出表单，缺项较多或不适合控件时用文字引导。任务表单可省略 fields，或者用 fieldIds 指定待补字段，由服务端生成控件和选项。`,
      "form_reply 的 savedDraftPatch 已写入草稿，保留这些值，勿重复写入。需要更新其余字段时，用回传的 draftVersion 或最新工具返回的版本。",
    );
  if (policy.allowedKinds.includes("form") && !policy.formsRequireTask)
    rules.push(`通用表单通过 fields 定义空控件，支持 text、textarea、number、select、multiselect，每次 1–${policy.maxFormFields} 项。选项由 provider 提供时只传 optionsKey，静态选项限 1–8 个，候选较多时改用文字收集。`);
  if (policy.allowedKinds.includes("question"))
    rules.push(
      "question卡片用于选择或开放问题，最多4个建议选项，不能把猜测的事实当作答案。",
    );
  if (policy.allowedKinds.includes("confirmation"))
    rules.push(
      "需要执行确认时，先完成业务草稿，再生成confirmation卡片，模型不能代替用户授权。",
    );
  rules.push("生成交互后等待用户，不重复解释卡片内容。");
  return rules.join("");
}
export const INTERACTION_RULES = interactionRules({
  allowedKinds: [...INTERACTION_KINDS],
  maxFormFields: 6,
});

export function interactionToolDefinition(policy: InteractionPolicy, fields: Record<string, unknown> = formFieldSchema) {
  return {
    name: "render_interaction",
    control: "await_user" as const,
    description: "按交互协议生成补问、表单或确认卡片。任务表单和确认卡片绑定最新草稿。",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: policy.allowedKinds },
        title: { type: "string" },
        ...(policy.formsRequireTask ? {} : {
          fields: { type: "array", items: fields, description: "通用表单的字段定义。" },
        }),
        ...(policy.allowedKinds.includes("form") ? {
          fieldIds: {
            type: "array", items: { type: "string" }, minItems: 1, maxItems: policy.maxFormFields,
            uniqueItems: true, description: "任务表单的待补字段 ID，省略则使用所有可填写的待补必填项。",
          },
        } : {}),
        submitLabel: { type: "string" },
        options: { type: "array", items: { type: "string" } },
      },
      required: ["kind", "title"],
      additionalProperties: false,
    },
  };
}

export class Interactions {
  private policy: InteractionPolicy;
  private providers: Map<string, FormOptionProvider>;
  constructor(
    policy: InteractionPolicy = {
      allowedKinds: [...INTERACTION_KINDS],
      maxFormFields: 6,
    },
    providers: Readonly<Record<string, FormOptionProvider>> = {},
  ) {
    this.policy = policy;
    this.providers = new Map(Object.entries(providers));
    for (const [key, provider] of this.providers) {
      if (
        !optionKeyPattern.test(key) || typeof provider?.load !== "function" ||
        typeof provider.description !== "string" || !provider.description.trim()
      )
        throw new Error(`表单选项提供器无效：${key}`);
    }
  }
  private availableKinds(hasTask?: boolean) {
    return hasTask === false && this.policy.formsRequireTask
      ? this.policy.allowedKinds.filter((kind) => kind !== "form")
      : this.policy.allowedKinds;
  }
  instructions(hasTask?: boolean) {
    const allowedKinds = this.availableKinds(hasTask);
    if (allowedKinds.length) return interactionRules({ ...this.policy, allowedKinds });
    return this.policy.allowedKinds.length ? "当前没有可用的交互卡，请用文字回复。" : "";
  }
  private taskFormFields(task: Task, tasks: TaskManager, fieldIds: unknown) {
    const missing = tasks.missingUserFields(task);
    if (missing.length > this.policy.maxFormFields)
      throw new Error("待补必填项超过表单上限，请先用文字引导");
    const fields: FormField[] = [];
    for (const field of missing) {
      if (field.kind === "url-list" || field.label.length > 80 ||
          (field.optionsKey && !this.providers.has(field.optionsKey))) continue;
      fields.push({
        id: field.name,
        type: field.optionsKey ? "select" : field.kind,
        label: field.label,
        required: true,
        ...(field.kind === "number"
          ? { min: field.min, max: field.max }
          : { maxLength: Math.min(field.maxLength ?? 200, 4000), optionsKey: field.optionsKey }),
      });
    }
    if (fieldIds === undefined) {
      if (!fields.length) throw new Error("当前草稿没有适合填写的必填项，请用文字引导");
      return parseFields(fields);
    }
    if (!Array.isArray(fieldIds) || !fieldIds.length || fieldIds.length > this.policy.maxFormFields)
      throw new Error("fieldIds 必须包含有效的待补字段");
    const selected = fieldIds.map((id) => fields.find((field) => field.id === id));
    if (selected.some((field) => !field)) throw new Error("表单仅接受当前可填写的待补必填项");
    return parseFields(selected);
  }
  private cards = new Map<string, { sessionId: string; card: Card }>();
  tools(
    sessionId: string,
    tasks: TaskManager,
    onCard: (card: Card) => void,
    options: { persistWithTurn?: boolean } = {},
  ): Tool[] {
    const allowedKinds = this.availableKinds(this.policy.formsRequireTask ? !!tasks.forSession(sessionId) : undefined);
    if (!allowedKinds.length) return [];
    const { optionsKey, ...staticFields } = formFieldSchema.properties;
    const fieldSchema = {
      ...formFieldSchema,
      properties: this.providers.size ? {
        ...staticFields,
        optionsKey: {
          ...optionsKey,
          enum: [...this.providers.keys()],
          description: "使用已注册的选项提供器时只传 optionsKey。" +
            [...this.providers].map(([key, provider]) => `\n${key}：${provider.description}`).join(""),
        },
      } : staticFields,
    };
    return [
      {
        ...interactionToolDefinition({ ...this.policy, allowedKinds }, fieldSchema),
        execute: (input) => {
          const i = input as any;
          if (
            !i ||
            !allowedKinds.includes(i.kind) ||
            typeof i.title !== "string" ||
            !i.title.trim() ||
            i.title.length > 300 ||
            (i.kind !== "form" && i.fieldIds !== undefined) ||
            Object.keys(i).some(
              (k) =>
                !["kind", "title", "options", "fields", "fieldIds", "submitLabel"].includes(
                  k,
                ),
            )
          )
            throw new Error("交互描述不合法");
          if (
            i.options !== undefined &&
            (!Array.isArray(i.options) ||
              i.options.length > 4 ||
              i.options.some(
                (s: unknown) => typeof s !== "string" || s.length > 120,
              ))
          )
            throw new Error("选项最多4个，每项最多120字");
          const card: Card = {
            id: randomUUID(),
            kind: i.kind,
            title: i.title,
            status: "pending",
          };
          if (i.kind === "question") card.options = i.options ?? [];
          else if (i.kind === "form") {
            const task = tasks.forSession(sessionId);
            if (this.policy.formsRequireTask || i.fieldIds !== undefined || (task && i.fields === undefined)) {
              if (!task) throw new Error("请先进入任务，再生成任务表单");
              if (i.fields !== undefined) throw new Error("任务表单由服务端绑定，请省略 fields");
              card.fields = this.taskFormFields(task, tasks, i.fieldIds);
              card.taskForm = true;
            } else {
              card.fields = parseFields(i.fields);
            }
            if (card.fields.length > this.policy.maxFormFields)
              throw new Error("字段数量超过交互配置上限");
            if (card.fields.some(({ optionsKey }) => optionsKey && !this.providers.has(optionsKey)))
              throw new Error("表单引用了未注册的选项提供器");
            if (
              i.submitLabel !== undefined &&
              (typeof i.submitLabel !== "string" ||
                !i.submitLabel.trim() ||
                i.submitLabel.length > 40)
            )
              throw new Error("提交按钮文案错误");
            card.submitLabel = i.submitLabel ?? "提交信息";
            if (task) {
              if (
                ![
                  "collecting",
                  "awaiting_confirmation",
                  "ready",
                  "failed",
                ].includes(task.status)
              )
                throw new Error("当前任务不能再收集信息");
              card.taskId = task.id;
              card.version = task.version;
            }
          } else {
            const task = tasks.forSession(sessionId);
            if (
              !task ||
              task.missing.length ||
              !["awaiting_confirmation", "failed"].includes(task.status)
            )
              throw new Error("草稿尚未准备好");
            card.taskId = task.id;
            card.version = task.version;
            card.snapshot = {
              subject: task.subject,
              draft: task.draft,
              execution: task.execution,
            };
          }
          if (!options.persistWithTurn) this.cards.set(card.id, { sessionId, card });
          onCard(structuredClone(card));
          return { interactionId: card.id, status: "waiting_for_user" };
        },
      },
    ];
  }
  private replies = new Map<
    string,
    { fingerprint: string; promise: Promise<ChatOutput> }
  >();
  private async loadOptions(key: string, sessionId: string, signal: AbortSignal): Promise<FormOption[]> {
    signal.throwIfAborted();
    const provider = this.providers.get(key);
    try {
      const options = await provider?.load({ sessionId, signal });
      signal.throwIfAborted();
      if (!Array.isArray(options) || options.length > 100) throw new Error();
      const values = new Set<string>();
      return options.map((option) => {
        if (
          typeof option?.value !== "string" || !option.value || option.value !== option.value.trim() ||
          option.value.length > 120 || values.has(option.value) ||
          typeof option.label !== "string" || !option.label.trim() || option.label.length > 120
        ) throw new Error();
        values.add(option.value);
        return { value: option.value, label: option.label };
      });
    } catch {
      signal.throwIfAborted();
      throw new HttpError(503, "选项暂时无法加载，请重试", "options_unavailable");
    }
  }
  async formOptions(id: string, sessionId: string, fieldId: string, tasks: TaskManager, signal: AbortSignal) {
    const card = tasks.store.card(sessionId, id)?.card;
    const field = card?.kind === "form" && card.fields?.find(({ id }) => id === fieldId);
    if (!field || !field.optionsKey) throw new HttpError(404, "表单选项不存在");
    if (card.taskForm) this.assertFormCurrent(card, sessionId, tasks);
    const options = await this.loadOptions(field.optionsKey, sessionId, signal);
    if (card.taskForm) this.assertFormCurrent(card, sessionId, tasks);
    return options.filter(({ value }) => value.length <= (field.maxLength ?? 120));
  }
  private assertFormCurrent(card: Card, sessionId: string, tasks: TaskManager) {
    if (!card.taskId) return;
    const task = tasks.forSession(sessionId);
    if (
      task?.id !== card.taskId || task.version !== card.version ||
      !["collecting", "awaiting_confirmation", "ready", "failed"].includes(task.status)
    )
      throw new HttpError(
        409,
        "表单对应的草稿已变化，请在对话中请求新的表单",
        "stale_interaction",
      );
    if (card.taskForm) {
      const missing = tasks.missingUserFields(task);
      if (card.fields?.some((field) => !missing.some((definition) =>
        definition.name === field.id && definition.optionsKey === field.optionsKey))) {
        throw new HttpError(409, "表单字段已变更，请在对话中请求新的表单", "stale_interaction");
      }
    }
  }
  async reply(
    id: string,
    sessionId: string,
    input: unknown,
    requestId: string,
    tasks: TaskManager,
    chat: ChatHandler,
    signal: AbortSignal,
    emit?: (event: ChatEvent) => void,
  ): Promise<ChatOutput> {
    const record = this.cards.get(id) ?? tasks.store.card(sessionId, id);
    if (
      !record ||
      record.sessionId !== sessionId ||
      record.card.kind !== "form"
    )
      throw new HttpError(404, "回复表单不存在");
    if (typeof requestId !== "string" || !requestId || requestId.length > 100)
      throw new HttpError(400, "需要有效requestId");
    const card = record.card,
      values = validateValues(card.fields!, input),
      fingerprint = JSON.stringify(values);
    const saved = tasks.store.reply(sessionId, id);
    if (saved) {
      if (saved.fingerprint !== fingerprint)
        throw new HttpError(
          409,
          "此表单已提交不同内容",
          "interaction_already_answered",
        );
      return saved.output;
    }
    const previous = this.replies.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new HttpError(
          409,
          "此表单已提交不同内容",
          "interaction_already_answered",
        );
      return previous.promise;
    }
    this.assertFormCurrent(card, sessionId, tasks);
    const message = JSON.stringify({
      type: "form_reply",
      interactionId: id,
      fields: card.fields!.map(({ id, label, type }) => ({ id, label, type })),
      values,
      draftVersion: card.version,
    });
    const promise = Promise.resolve().then(async () => {
      const fields = card.fields!.filter((field) => field.optionsKey && Object.hasOwn(values, field.id));
      if (fields.length) {
        const keys = new Set(fields.map((field) => field.optionsKey!));
        const allowed = new Map(await Promise.all([...keys].map(async (key) => [
          key, new Set((await this.loadOptions(key, sessionId, signal)).map(({ value }) => value)),
        ] as const)));
        const errors: Record<string, string> = {};
        for (const { id, optionsKey } of fields) {
          const selected = Array.isArray(values[id]) ? values[id] as unknown[] : [values[id]];
          if (selected.some((value) => !allowed.get(optionsKey!)!.has(value as string)))
            errors[id] = "选项已更新，请重新选择";
        }
        if (Object.keys(errors).length) throw new FormValidationError(errors);
        this.assertFormCurrent(card, sessionId, tasks);
      }
      return chat(
        {
          sessionId, message, formReply: {
            id, fingerprint,
            ...(card.taskId && card.version !== undefined ? {
              task: {
                id: card.taskId,
                version: card.version,
                patch: card.taskForm ? values : undefined,
              },
            } : {}),
          },
        },
        signal,
        emit,
      );
    });
    this.replies.set(id, { fingerprint, promise });
    try {
      const output = await promise;
      card.status = "completed";
      card.values = values;
      return output;
    } catch (error) {
      this.replies.delete(id);
      throw error;
    }
  }
  async confirm(id: string, sessionId: string, tasks: TaskManager) {
    const record = this.cards.get(id) ?? tasks.store.card(sessionId, id);
    if (
      !record ||
      record.sessionId !== sessionId ||
      record.card.kind !== "confirmation"
    )
      throw new HttpError(404, "确认卡片不存在");
    const card = record.card;
    const task = await tasks.confirm(card.taskId!, sessionId, card.version!);
    if (task.status === "succeeded") {
      card.status = "completed";
      card.result = task.result;
    }
    return {
      card: {
        ...structuredClone(card),
        executionStatus: task.status === "execution_unknown" ? task.status : undefined,
      },
      result: task.result,
      status: task.status,
      error: task.error,
    };
  }
}
