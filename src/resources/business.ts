import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import type { BusinessConfig } from "../config/index.ts";
import { markdownChanges, type Passage } from "./markdown.ts";

type Guide = {
  id: string;
  topic: string;
  module: string;
  answer: string;
  source: string;
  aliases?: string[];
};
export type Business = BusinessConfig & {
  search: (query: string) => Passage[];
};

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
    const guides = new Map<string, Guide>();
    if (business.knowledgeDir) {
      const dir = new URL(business.knowledgeDir + "/", root);
      if (lstatSync(new URL(business.knowledgeDir, root)).isSymbolicLink())
        throw new Error("业务知识目录不能是符号链接");
      for (const file of readdirSync(dir, { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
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
    }
    type Indexed = { passage: Passage; title: Set<string>; body: Set<string> };
    const postings = new Map<string, Set<Indexed>>();
    const files = new Map<string, Indexed[]>();
    function replace(file: string, passages: Passage[]) {
      for (const row of files.get(file) ?? []) {
        for (const term of new Set([...row.title, ...row.body])) {
          const hits = postings.get(term)!;
          hits.delete(row);
          if (!hits.size) postings.delete(term);
        }
      }
      const rows = passages.map((passage) => ({
        passage,
        title: words([passage.topic, ...(passage.aliases ?? [])].join(" ")),
        body: words(passage.answer),
      }));
      files.set(file, rows);
      for (const row of rows)
        for (const term of new Set([...row.title, ...row.body])) {
          if (!postings.has(term)) postings.set(term, new Set());
          postings.get(term)!.add(row);
        }
    }
    replace("@faq", [...guides.values()]);
    const refresh = business.documents && markdownChanges(business.documents);
    refresh?.(replace);
    if (!business.documents && !guides.size)
      throw Error("业务知识库为空：" + id);
    function search(query: string) {
      refresh?.(replace);
      const scores = new Map<Indexed, number>();
      for (const term of words(query)) {
        if (
          ["的", "了", "吗", "是", "我", "怎么", "如何", "什么", "？"].includes(
            term,
          )
        )
          continue;
        const hits = postings.get(term);
        if (!hits) continue;
        const weight = 1 / Math.sqrt(hits.size);
        for (const row of hits)
          scores.set(
            row,
            (scores.get(row) ?? 0) + weight * (row.title.has(term) ? 5 : 1),
          );
      }
      let remaining = 9000;
      const results: Passage[] = [];
      for (const [row] of [...scores].sort((a, b) => b[1] - a[1])) {
        if (row.passage.answer.length > remaining) continue;
        const { topic, answer, source, version } = row.passage;
        results.push({ topic, answer, source, version });
        remaining -= answer.length;
        if (results.length === 3) break;
      }
      return results;
    }
    businesses.set(id, { ...business, search });
  }
  return businesses;
}
