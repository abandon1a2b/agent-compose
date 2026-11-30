import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { Tool } from "../types.ts";

type Entry = { topic: string; answer: string; source: string };

export function loadKnowledgeTool(path: URL): Tool {
  const catalog: unknown = parse(readFileSync(path, "utf8"));
  if (!Array.isArray(catalog) || !catalog.length)
    throw new Error("知识库必须是非空条目列表");
  const entries = new Map<string, Entry>();
  for (const entry of catalog) {
    if (!entry || !["topic", "answer", "source"].every(
      key => typeof entry[key] === "string" && entry[key].trim(),
    ) || entries.has(entry.topic)) throw new Error("知识库条目字段缺失或主题重复");
    const { topic, answer, source } = entry;
    entries.set(topic, { topic, answer, source });
  }
  return {
    name: "lookup_support_guide",
    description: "按主题查询客服知识库，返回产品说明、适用条件和依据。可多次查询相关主题。",
    parameters: {
      type: "object", properties: { topic: { type: "string", enum: [...entries.keys()] } },
      required: ["topic"], additionalProperties: false,
    },
    execute(input) {
      const topic = (input as {topic?: unknown} | null)?.topic;
      if (typeof topic !== "string" || !entries.has(topic)) throw new Error("请选择知识库中列出的主题");
      return structuredClone(entries.get(topic)!);
    },
  };
}
