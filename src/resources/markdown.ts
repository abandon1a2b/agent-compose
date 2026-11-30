import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, isAbsolute, sep } from "node:path";

export type Passage = {
  topic: string;
  answer: string;
  source: string;
  version?: string;
  aliases?: string[];
};
export type Documents = {
  root: string;
  files: string[];
  aliases?: Record<string, string[]>;
};

// Keep headings inside fenced examples literal, including shorter nested fences.
function sections(
  text: string,
  source: string,
  aliases: Documents["aliases"],
): Passage[] {
  const version = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const result: Passage[] = [],
    headings: string[] = [];
  let lines: string[] = [],
    fence = "",
    start = 1,
    length = 0;
  function flush() {
    const answer = lines.join("\n").trim();
    const topic = headings.filter(Boolean).join(" / ") || source;
    if (answer)
      result.push({
        topic,
        answer,
        source: source + ":" + start,
        version,
        aliases: aliases?.[source + "#" + headings.at(-1)],
      });
    lines = [];
    length = 0;
  }
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    // Break long sections at line boundaries, never in the middle of a fenced block.
    if (!fence && length >= 2800) {
      flush();
      start = index + 1;
    }
    length += line.length + 1;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push(line);
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = "";
      continue;
    }
    if (marker) fence = marker[1];
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!heading) {
      lines.push(line);
      continue;
    }
    flush();
    headings.length = heading[1].length;
    headings[headings.length - 1] = heading[2].replace(/\s+#+$/, "");
    start = index + 1;
  }
  flush();
  return result;
}

// Check the explicit file list on retrieval, so edits/deletions also work in production.
export function markdownChanges(config: Documents) {
  const root = realpathSync(config.root);
  const stamps = new Map<string, string>();
  return function refresh(
    replace: (file: string, passages: Passage[]) => void,
  ) {
    for (const file of config.files) {
      const path = resolve(root, file);
      try {
        const canonical = realpathSync(path);
        const rel = relative(root, canonical);
        if (
          rel === ".." ||
          rel.startsWith(".." + sep) ||
          isAbsolute(rel) ||
          canonical !== path
        )
          throw Error("资料路径跨目录或包含符号链接：" + file);
        const stat = statSync(path, { bigint: true });
        if (!stat.isFile())
          throw Error("资料必须是普通 Markdown 文件：" + file);
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(
          "/",
        );
        if (stamps.get(file) === stamp) continue;
        replace(
          file,
          sections(readFileSync(path, "utf8"), file, config.aliases),
        );
        stamps.set(file, stamp);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        if (stamps.delete(file)) replace(file, []);
      }
    }
  };
}
