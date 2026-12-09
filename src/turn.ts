import {
  compactContext,
  contextMessages,
  defaultCompressionPolicy,
  validateCompressionPolicy,
  type CompressionPolicy,
  type Conversation,
} from "./compression.ts";
import { runLoop } from "./loop.ts";
import { estimateInputTokens } from "./token-budget.ts";
import { createToolSet } from "./tool-executor.ts";
import { HttpError, type ChatEvent, type Message, type Model, type Tool } from "./types.ts";

export type TurnPhase = { systemPrompt: string; tools: Tool[] };

export type TurnOptions = {
  model: Model;
  conversation: Conversation;
  input: Message & { role: "user" };
  phase: TurnPhase;
  signal: AbortSignal;
  compression?: Partial<CompressionPolicy>;
  forceCompression?: boolean;
  summaryPrompt?: string;
  maxSteps?: number;
  stopOnAwaitingUser?: boolean;
  loadToolsOnDemand?: boolean;
  onHandoff?: () => TurnPhase;
  emit?: (event: ChatEvent) => void;
};

/** Run a prepared turn and return the new context and transcript for the caller to save. */
export async function runTurn(options: TurnOptions) {
  const { model, input, phase, signal, maxSteps = 6 } = options;
  const policy = validateCompressionPolicy({ ...defaultCompressionPolicy, ...options.compression });
  const tools = createToolSet(phase.tools, options.loadToolsOnDemand);
  const compacted = await compactContext({
    model,
    conversation: options.conversation,
    systemPrompt: phase.systemPrompt,
    input,
    tools: tools.step().tools,
    signal,
    policy,
    force: options.forceCompression,
    summaryPrompt: options.summaryPrompt,
  });
  const limits = {
    stopOnAwaitingUser: options.stopOnAwaitingUser,
    maxInputTokens: compacted.info.inputBudgetTokens,
    maxOutputTokens: policy.reservedOutputTokens,
    emit: options.emit,
  };
  let context = compacted.conversation;
  let prepared = contextMessages(phase.systemPrompt, context, input);
  let result = await runLoop(model, tools, prepared, signal, maxSteps, limits);
  const beforeHandoff: Message[] = [];
  while (result.contextChanged) {
    if (result.modelCalls >= maxSteps)
      throw new HttpError(422, "上下文已切换，当前回合的模型调用预算已用完", "handoff_step_limit");
    if (!options.onHandoff)
      throw new HttpError(422, "工具请求切换上下文，但未提供后续阶段");
    const phaseMessages = result.messages.slice(prepared.length - 1);
    // Each phase starts with the same input. Include it only once in the transcript.
    beforeHandoff.push(...(beforeHandoff.length ? phaseMessages.slice(1) : phaseMessages));
    const next = options.onHandoff();
    const freshTools = createToolSet(next.tools, options.loadToolsOnDemand);
    context = { messages: [] };
    prepared = contextMessages(next.systemPrompt, context, input);
    const after = estimateInputTokens(prepared, freshTools.step().tools);
    Object.assign(compacted.info, {
      reason: "context_handoff",
      afterInputTokens: after,
      afterRatio: after / compacted.info.inputBudgetTokens,
      targetReached: after <= compacted.info.targetTokens,
      keptTurns: 0,
    });
    const continued = await runLoop(
      model, freshTools, prepared, signal, maxSteps - result.modelCalls, limits,
    );
    result = {
      ...continued,
      modelCalls: result.modelCalls + continued.modelCalls,
      toolCalls: [...result.toolCalls, ...continued.toolCalls],
    };
  }
  signal.throwIfAborted();
  const turn = result.messages.slice(prepared.length - 1);
  return {
    conversation: {
      summary: context.summary,
      messages: [...context.messages, ...turn],
    },
    messages: beforeHandoff.length ? [...beforeHandoff, ...turn.slice(1)] : turn,
    output: {
      reply: result.reply,
      textParts: turn
        .filter((message) => message.role === "assistant" && message.content.trim())
        .map((message) => message.content),
      modelCalls: result.modelCalls + compacted.info.modelCalls,
      toolCalls: result.toolCalls,
      compression: compacted.info,
    },
  };
}
