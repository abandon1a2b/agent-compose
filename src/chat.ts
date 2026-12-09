import { createHash, randomUUID } from "node:crypto";
import { createChatWorkflow } from "./chat-workflow.ts";
import {
  defaultCompressionPolicy,
  validateCompressionPolicy,
  type CompressionPolicy,
} from "./compression.ts";
import type { RuntimeConfig, ApplicationConfig } from "./config/index.ts";
import { Interactions } from "./interactions.ts";
import { TaskManager } from "./tasks/index.ts";
import { runTurn } from "./turn.ts";
import { HttpError, isChatRequestId, type ChatHandler, type Model, type Tool } from "./types.ts";

export function createChatHandler(
  model: Model,
  tools: Tool[],
  options: Partial<CompressionPolicy> = {},
  tasks: TaskManager = new TaskManager(),
  interactions: Interactions = new Interactions(),
  settings: { runtime?: RuntimeConfig; application?: ApplicationConfig } = {},
): ChatHandler {
  const compression = validateCompressionPolicy({ ...defaultCompressionPolicy, ...options });
  const prepare = createChatWorkflow(tools, tasks, interactions, settings.application);
  const store = tasks.store;
  const active = new Set<string>();

  return async (input, signal, emit) => {
    const { sessionId, requestId, message, compress, preset, images, formReply } = input;
    signal.throwIfAborted();
    let id = sessionId;
    if (requestId !== undefined) {
      if (!isChatRequestId(requestId) || formReply)
        throw new HttpError(400, "requestId 格式错误");
      const fingerprint = createHash("sha256").update(JSON.stringify([
        sessionId ?? null, message, compress ?? false, preset ?? null, images ?? [],
      ])).digest("hex");
      const request = store.claimChatRequest(requestId, fingerprint, sessionId);
      if (request.output) return request.output;
      id = request.sessionId;
    }
    const previous = id ? store.session(id) : undefined;
    if (sessionId && !previous)
      throw new HttpError(404, "会话不存在");
    id ??= randomUUID();
    if (active.has(id))
      throw new HttpError(409, "该会话正在回答，请等待完成", "session_busy");

    active.add(id);
    try {
      const prepared = prepare(id, input);
      const conversation = previous && (previous.taskId ?? undefined) === prepared.taskId
        ? previous.context
        : { messages: [] };
      const turn = await runTurn({
        model,
        conversation,
        phase: prepared.phase,
        input: prepared.input,
        onHandoff: prepared.onHandoff,
        compression,
        forceCompression: compress,
        summaryPrompt: settings.application?.summaryPrompt,
        maxSteps: settings.runtime?.maxModelSteps,
        stopOnAwaitingUser: settings.runtime?.interaction.stopOnAwaitingUser,
        loadToolsOnDemand: settings.application?.loadToolsOnDemand,
        signal,
        emit,
      });
      signal.throwIfAborted();
      const metrics = turn.output.compression;
      const output = {
        ...turn.output,
        compression: metrics.reason === "context_handoff"
          ? { ...metrics, reason: "task_switched" }
          : metrics,
        sessionId: id,
        interactions: prepared.cards,
        task: tasks.forSession(id),
      };
      store.commit(
        id, previous?.seq ?? 0, prepared.taskId, turn.conversation, turn.messages, output,
        formReply, requestId,
      );
      return output;
    } catch (error) {
      if (error instanceof HttpError && error.code === "handoff_step_limit")
        throw new HttpError(error.status, "任务已切换，请继续提供内容");
      throw error;
    } finally {
      active.delete(id);
    }
  };
}
