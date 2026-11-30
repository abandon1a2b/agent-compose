import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import type { BusinessConfig } from "../config/index.ts";
import type { Tool } from "../types.ts";

type Guide = {
  id: string;
  topic: string;
  module: string;
  answer: string;
  source: string;
  aliases?: string[];
};
export type Business = BusinessConfig & { tool: Tool };

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
function words(text: string) {
  return new Set(
    [...segmenter.segment(text.toLowerCase())]
      .filter((w) => w.isWordLike)
      .map((w) => w.segment),
  );
}

export function loadBusinesses(
  config: Record<string, BusinessConfig> = {},
  root: URL,
) {
  const businesses = new Map<string, Business>();
  for (const [id, business] of Object.entries(config)) {
    const dir = new URL(business.knowledgeDir + "/", root);
    if (lstatSync(new URL(business.knowledgeDir, root)).isSymbolicLink())
      throw new Error("业务知识目录不能是符号链接");
    const guides = new Map<string, Guide>();
    for (const file of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!file.isFile() || !/\.ya?ml$/i.test(file.name)) continue;
      const entries = parse(
        readFileSync(new URL(encodeURIComponent(file.name), dir), "utf8"),
      );
      if (!Array.isArray(entries))
        throw new Error("知识文件必须是列表：" + file.name);
      for (const guide of entries) {
        if (
          !guide ||
          !["id", "topic", "module", "answer", "source"].every(
            (k) => typeof guide[k] === "string" && guide[k].trim(),
          ) ||
          (guide.aliases !== undefined &&
            (!Array.isArray(guide.aliases) ||
              !guide.aliases.every((a: unknown) => typeof a === "string"))) ||
          guides.has(guide.id)
        )
          throw new Error("知识条目无效或 ID 重复：" + file.name);
        guides.set(guide.id, guide);
      }
    }
    if (!guides.size) throw new Error("业务知识库为空：" + id);
    const index = [...guides.values()].map((g) => ({
      guide: g,
      title: words([g.topic, ...(g.aliases ?? [])].join(" ")),
      body: words(g.answer),
    }));
    const tool: Tool = {
      name: "search_support_guide",
      description: "使用关键词查询当前业务知识库，返回最多三条相关说明及来源。",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      execute(input) {
        const query = (input as { query?: unknown } | null)?.query;
        if (typeof query !== "string" || !query.trim() || query.length > 500)
          throw new Error("请输入 1–500 字查询");
        const terms = words(query);
        return index
          .map(({ guide, title, body }) => {
            let score = 0;
            for (const term of terms)
              score += (title.has(term) ? 4 : 0) + (body.has(term) ? 1 : 0);
            return { guide, score };
          })
          .filter((hit) => hit.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 3)
          .map(({ guide: { id, module, topic, answer, source } }) => ({
            id,
            module,
            topic,
            answer,
            source,
          }));
      },
    };
    businesses.set(id, { ...business, tool });
  }
  return businesses;
}
