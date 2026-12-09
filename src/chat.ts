import { defaultRole } from "./config/defaults.ts";
import type { RuntimeConfig, ApplicationConfig } from "./config/index.ts";
import { estimateInputTokens } from "./token-budget.ts";
import { attachmentLabel, resolveImages } from "./images.ts";
import { Interactions, type Card } from "./interactions.ts";
import { TaskManager } from "./tasks/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { runLoop } from "./loop.ts";
import { createToolSet } from "./tool-executor.ts";
import {
  compactContext,
  contextMessages,
  defaultCompressionPolicy,
  validateCompressionPolicy,
  type CompressionPolicy,
} from "./compression.ts";
import {
  HttpError,
  isChatRequestId,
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
  settings: { runtime?: RuntimeConfig; application?: ApplicationConfig } = {},
): ChatHandler {
  const policy = validateCompressionPolicy({
    ...defaultCompressionPolicy,
    ...options,
  });
  const active = new Set<string>();
  const app = settings.application;
  const baseSystemPrompt =
    (app?.role ?? defaultRole) +
    (app?.scope
      ? `\n允许话题：${app.scope.allowedTopics.join("；")}。明显无关的问题不展开回答，仅回复：${app.scope.outOfScopeReply}`
      : "");
  const maxSteps = settings.runtime?.maxModelSteps ?? 6;
  const stopOnAwaitingUser =
    settings.runtime?.interaction.stopOnAwaitingUser ?? false;
  const instructions = (
    task: ReturnType<TaskManager["forSession"]>,
    id: string,
  ) =>
    baseSystemPrompt +
    "\n" +
    interactions.instructions() +
    (task ? "\n" + tasks.instructions(task) : "") +
    (tasks.routingTools(id).length
      ? "\n用户明确要求新任务或切换时用start_task；不明确时补问，不把旧草稿事实复制到新任务。暂停任务索引：" +
        JSON.stringify(tasks.routingContext(id))
      : "");

  return async (
    { sessionId, requestId, message, compress, preset, images, formReply },
    signal,
    emit,
  ) => {
    signal.throwIfAborted();
    let id = sessionId;
    if (requestId !== undefined) {
      if (!isChatRequestId(requestId) || formReply)
        throw new HttpError(400, "requestId 格式错误");
      const fingerprint = createHash("sha256").update(JSON.stringify([
        sessionId ?? null, message, compress ?? false, preset ?? null, images ?? [],
      ])).digest("hex");
      const request = tasks.store.claimChatRequest(requestId, fingerprint, sessionId);
      if (request.output) return request.output;
      id = request.sessionId;
    }
    const previous = id ? tasks.store.session(id) : undefined;
    if (sessionId && !previous)
      throw new HttpError(404, "会话不存在");
    id ??= randomUUID();
    if (active.has(id))
      throw new HttpError(409, "该会话正在回答，请等待完成", "session_busy");
    const session = previous ?? {
      context: { messages: [] },
      seq: 0,
      taskId: undefined,
    };
    active.add(id);
    try {
      let task = tasks.ensure(id, preset);
      const startTaskId = task?.id;
      const cards: Card[] = [];
      const availableTools = createToolSet([
        ...(task ? tasks.tools(id) : tools),
        ...tasks.routingTools(id),
        ...interactions.tools(id, tasks, (card) => cards.push(card)),
      ], app?.loadToolsOnDemand);
      const systemPrompt = instructions(task, id);
      const attached = resolveImages(images ?? []);
      const input: Message = {
        role: "user",
        content:
          message +
          (attached.length
            ? attachmentLabel +
              JSON.stringify(
                attached.map(({ name, reference }) => ({ name, reference })),
              )
            : ""),
        ...(attached.length ? { images: attached } : {}),
      };
      const compacted = await compactContext({
        model,
        conversation:
          (session.taskId ?? undefined) !== task?.id
            ? { messages: [] }
            : session.context,
        systemPrompt,
        input,
        tools: availableTools.step().tools,
        signal,
        policy,
        force: compress,
        summaryPrompt: app?.summaryPrompt,
      });
      let prepared = contextMessages(
        systemPrompt,
        compacted.conversation,
        input,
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
        const freshTools = createToolSet([
          ...(task ? tasks.tools(id) : tools),
          ...interactions.tools(id, tasks, (c) => cards.push(c)),
        ], app?.loadToolsOnDemand);
        compacted.conversation = { messages: [] };
        prepared = contextMessages(
          instructions(task, id) +
            "\n本请求的任务切换已完成，继续处理当前用户消息，不要重复切换。",
          compacted.conversation,
          input,
        );
        const after = estimateInputTokens(prepared, freshTools.step().tools);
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
      signal.throwIfAborted();
      const turn = result.messages.slice(prepared.length - 1);
      const output = {
        sessionId: id,
        interactions: cards,
        task: tasks.forSession(id),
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
        requestId,
      );
      return output;
    } finally {
      active.delete(id);
    }
  };
}
