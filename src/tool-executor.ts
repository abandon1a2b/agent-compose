import type { Tool, ToolCall } from "./types.ts";

export type ToolResult =
  { ok: true; value: unknown } | { ok: false; error: string };

/** Only registered tools can execute. Model-provided names never resolve to code paths. */
export function createToolExecutor(tools: Tool[]) {
  const registry = new Map<string, Tool>();
  for (const tool of tools) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(tool.name) ||
      registry.has(tool.name)
    ) {
      throw new Error(`工具名称无效或重复：${tool.name}`);
    }
    registry.set(tool.name, tool);
  }
  return async (call: ToolCall, signal: AbortSignal): Promise<ToolResult> => {
    signal.throwIfAborted();
    try {
      const tool = registry.get(call.name);
      if (!tool) throw new Error(`未注册工具：${call.name}`);
      let input: unknown;
      try {
        input = JSON.parse(call.arguments);
      } catch {
        throw new Error("工具参数必须是合法 JSON");
      }
      const value = await tool.execute(input, signal);
      signal.throwIfAborted();
      // Ensure a tool cannot break the next model request with a non-JSON result.
      const encoded = JSON.stringify(value ?? null);
      if (encoded === undefined) throw new Error("工具结果必须可序列化为 JSON");
      return { ok: true, value: JSON.parse(encoded) };
    } catch (error) {
      signal.throwIfAborted();
      return {
        ok: false,
        error: error instanceof Error ? error.message : "工具执行失败",
      };
    }
  };
}

const selectorName = "select_tools";

export function toolSelectorDefinition(tools: Pick<Tool, "name" | "description">[]) {
  return {
    name: selectorName,
    description:
      "选择处理当前请求所需的工具。选中后在下一模型步骤获得参数定义。" +
      tools.map(({ name, description }) => `\n${name}：${description}`).join(""),
    parameters: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: {
            type: "string",
            ...(tools.length ? { enum: [...new Set(tools.map(({ name }) => name))] } : {}),
          },
        },
      },
      required: ["tools"],
      additionalProperties: false,
    },
  };
}

/** A tool selection lives for one pass through the model loop. */
export function createToolSet(tools: Tool[], onDemand = false) {
  if (!onDemand || !tools.length) {
    const execute = createToolExecutor(tools);
    return { step: () => ({ tools, execute }) };
  }

  const names = new Set(tools.map(({ name }) => name));
  const selected = new Set<string>();
  const selector: Tool = {
    ...toolSelectorDefinition(tools),
    execute(input) {
      if (!input || typeof input !== "object" || Object.keys(input).length !== 1)
        throw new Error("请提供需要加载的工具名称列表");
      const { tools: requested } = input as { tools?: unknown };
      if (
        !Array.isArray(requested) || !requested.length ||
        new Set(requested).size !== requested.length ||
        requested.some((name) => typeof name !== "string" || !names.has(name))
      ) throw new Error("工具名称无效或重复");
      for (const name of requested) selected.add(name);
      return { tools: [...selected] };
    },
  };
  const execute = createToolExecutor([selector, ...tools]);
  return {
    step() {
      const visible = [selector, ...tools.filter(({ name }) => selected.has(name))];
      const visibleNames = new Set(visible.map(({ name }) => name));
      return {
        tools: visible,
        async execute(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
          if (!visibleNames.has(call.name))
            return { ok: false, error: `当前步骤未开放工具：${call.name}` };
          return execute(call, signal);
        },
      };
    },
  };
}
