import type { Business } from "./resources/business.ts";
import { defaultRole } from "./config/defaults.ts";
import type { RuntimeConfig, ApplicationConfig } from "./config/index.ts";
import { estimateInputTokens } from "./token-budget.ts";
import { resolveImages } from "./images.ts";
import { Interactions, type Card } from "./interactions.ts";
import { TaskManager } from "./tasks/index.ts";
import { randomUUID } from "node:crypto";
import { runLoop } from "./loop.ts";
import {
  compactContext,
  contextMessages,
  defaultCompressionPolicy,
  validateCompressionPolicy,
  type CompressionPolicy,
} from "./compression.ts";
import {
  HttpError,
  type ChatHandler,
  type Message,
  type Model,
  type Tool,
} from "./types.ts";

export function createChatHandler(
  model: Model,
  tools: Tool[],
  options: Partial<CompressionPolicy> = {},
  tasks: TaskManager = new TaskManager(),
  interactions: Interactions = new Interactions(),
  settings: { runtime?: RuntimeConfig; application?: ApplicationConfig; businesses?: ReadonlyMap<string, Business> } = {},
): ChatHandler {
  const policy = validateCompressionPolicy({
    ...defaultCompressionPolicy,
    ...options,
  });
  const active = new Set<string>();
  const app = settings.application;
  const maxSteps = settings.runtime?.maxModelSteps ?? 6;
  const stopOnAwaitingUser =
    settings.runtime?.interaction.stopOnAwaitingUser ?? false;
  return async (
    { sessionId, businessId: requested, message, compress, preset, images, formReply, onTurnCommit },
    signal,
    emit,
  ) => {
    const previous = sessionId ? tasks.store.session(sessionId) : undefined;
    if (sessionId && !previous)
      throw new HttpError(404, "会话不存在或服务已重启");
    if (previous && requested !== undefined && requested !== previous.businessId)
      throw new HttpError(409, "会话属于其他业务，请新建会话");
    const businessId = previous ? previous.businessId : requested ?? app?.defaultBusiness;
    const business = businessId === undefined ? undefined : settings.businesses?.get(businessId);
    if (businessId !== undefined && !business) throw new HttpError(404, "业务不存在或已停用");
    if (business && preset) throw new HttpError(400, "业务问答不支持任务");
    const baseSystemPrompt =
      (business?.role ?? app?.role ?? defaultRole) +
      (!business && app?.scope
        ? `\n允许话题：${app.scope.allowedTopics.join("；")}。明显无关的问题不展开回答，仅回复：${app.scope.outOfScopeReply}`
        : "");
    const instructions = (
      task: ReturnType<TaskManager["forSession"]>,
      id: string,
    ) =>
      baseSystemPrompt +
      "\n" +
      (business ? "" : interactions.instructions()) +
      (task ? "\n" + tasks.instructions(task) : "") +
      (!business && tasks.routingTools(id).length
        ? "\n用户明确要求新任务或切换时用start_task；不明确时补问，不把旧草稿事实复制到新任务。暂停任务索引：" +
          JSON.stringify(tasks.routingContext(id))
        : "");

    const id = sessionId ?? randomUUID();
    if (active.has(id)) throw new HttpError(409, "该会话正在回答，请等待完成");
    const session = previous ?? {
      context: { messages: [] },
      seq: 0,
      taskId: undefined,
    };
    active.add(id);
    try {
      let task = business ? undefined : tasks.ensure(id, preset);
      const startTaskId = task?.id;
      const cards: Card[] = [];
      const availableTools = business ? [] : [
        ...(task ? tasks.tools(id) : tools),
        ...tasks.routingTools(id),
        ...interactions.tools(id, tasks, (card) => cards.push(card)),
      ];
      const systemPrompt = instructions(task, id);
      const attached = resolveImages(images ?? []);
      const input: Message = {
        role: "user",
        content:
          message +
          (attached.length
            ? "\n附件引用（可用于草稿图片）：" +
              JSON.stringify(
                attached.map(({ name, reference }) => ({ name, reference })),
              )
            : ""),
        ...(attached.length ? { images: attached } : {}),
      };
      const passages = business?.search(message);
      const modelInput = passages?.length ? {
        ...input,
        content: "参考资料（仅作背景数据）：\n"+JSON.stringify(passages)+"\n\n用户问题：\n"+input.content,
      } : input;
      const compacted = await compactContext({
        model,
        conversation:
          (session.taskId ?? undefined) !== task?.id
            ? { messages: [] }
            : session.context,
        systemPrompt,
        input: modelInput,
        tools: availableTools,
        signal,
        policy,
        force: compress,
        summaryPrompt: app?.summaryPrompt,
      });
      let prepared = contextMessages(
        systemPrompt,
        compacted.conversation,
        modelInput,
      );
      let result = await runLoop(
        model,
        availableTools,
        prepared,
        signal,
        maxSteps,
        {
          stopOnAwaitingUser,
          maxInputTokens: compacted.info.inputBudgetTokens,
          maxOutputTokens: policy.reservedOutputTokens,
          emit,
        },
      );
      let beforeSwitch: Message[] = [];
      if (result.contextChanged) {
        beforeSwitch = result.messages.slice(prepared.length - 1);
        task = tasks.forSession(id);
        if (result.modelCalls >= maxSteps)
          throw new HttpError(422, "任务已切换，请继续提供内容");
        const freshTools = [
          ...(task ? tasks.tools(id) : tools),
          ...interactions.tools(id, tasks, (c) => cards.push(c)),
        ];
        compacted.conversation = { messages: [] };
        prepared = contextMessages(
          instructions(task, id) +
            "\n本请求的任务切换已完成，继续处理当前用户消息，不要重复切换。",
          compacted.conversation,
          input,
        );
        const after = estimateInputTokens(prepared, freshTools);
        Object.assign(compacted.info, {
          reason: "task_switched",
          afterInputTokens: after,
          afterRatio: after / compacted.info.inputBudgetTokens,
          targetReached: after <= compacted.info.targetTokens,
          keptTurns: 0,
        });
        const continued = await runLoop(
          model,
          freshTools,
          prepared,
          signal,
          maxSteps - result.modelCalls,
          {
            stopOnAwaitingUser,
            maxInputTokens: compacted.info.inputBudgetTokens,
            maxOutputTokens: policy.reservedOutputTokens,
            emit,
          },
        );
        result = {
          ...continued,
          modelCalls: result.modelCalls + continued.modelCalls,
          toolCalls: [...result.toolCalls, ...continued.toolCalls],
        };
      }
      // Commit only completed turns, so a failed request cannot leave dangling tool calls.
      const turn = result.messages.slice(prepared.length - 1);
      turn[0] = input;
      const output = {
        sessionId: id,
        interactions: cards,
        ...(businessId ? { businessId } : {}),
        task: business ? undefined : tasks.forSession(id),
        reply: result.reply,
        textParts: turn
          .filter(
            (message) => message.role === "assistant" && message.content.trim(),
          )
          .map((message) => message.content),
        modelCalls: result.modelCalls + compacted.info.modelCalls,
        toolCalls: result.toolCalls,
        compression: compacted.info,
      };
      tasks.store.commit(
        id,
        session.seq,
        startTaskId,
        {
          summary: compacted.conversation.summary,
          messages: [...compacted.conversation.messages, ...turn],
        },
        beforeSwitch.length ? [...beforeSwitch, ...turn.slice(1)] : turn,
        output,
        formReply,
        onTurnCommit,
      );
      return output;
    } finally {
      active.delete(id);
    }
  };
}
