import { randomUUID } from "node:crypto";
import { getCurrentTime } from "../src/tools/current-time.ts";
import type { Model } from "../src/types.ts";

export function withCurrentTimeMock(model: Model): Model {
  return {
    async complete(messages, tools, signal, options) {
      const last = messages.at(-1);
      const selected = last?.role === "tool" && messages.at(-2)?.toolCalls?.some(
        ({ name, id }) => name === "select_tools" && id === last.toolCallId,
      );
      const request = selected ? messages.at(-3) : last;
      if (options?.purpose !== "summary" && request?.role === "user" &&
          /时间|几点|今天几号|\btime\b/i.test(request.content)) {
        if (tools.some(({ name }) => name === getCurrentTime.name))
          return {
            role: "assistant", content: "",
            toolCalls: [{ id: randomUUID(), name: getCurrentTime.name, arguments: "{}" }],
          };

        const selector = tools.find(({ name }) => name === "select_tools");
        const properties = selector?.parameters.properties as {
          tools?: { items?: { enum?: string[] } };
        } | undefined;
        if (!selected && properties?.tools?.items?.enum?.includes(getCurrentTime.name))
          return {
            role: "assistant", content: "",
            toolCalls: [{
              id: randomUUID(),
              name: "select_tools",
              arguments: JSON.stringify({ tools: [getCurrentTime.name] }),
            }],
          };
      }
      return model.complete(messages, tools, signal, options);
    },
  };
}
