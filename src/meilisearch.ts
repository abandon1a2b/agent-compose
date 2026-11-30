import { setTimeout as delay } from "node:timers/promises";
import type { SqliteStore } from "./storage.ts";
import type { Task } from "./tasks/index.ts";
import type { Message } from "./types.ts";

/** Explicit opt-in export. The application never starts or schedules indexing. */
export async function indexSqlite(
  store: SqliteStore,
  url: URL,
  apiKey?: string,
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  async function request(path: string, documents?: unknown[]) {
    const response = await fetch(new URL(path, url), {
      method: documents ? "POST" : "GET",
      headers,
      body: documents ? JSON.stringify(documents) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Meilisearch HTTP ${response.status}`);
    return response.json();
  }
  for (const index of ["turns", "tasks"] as const) {
    let cursor = "";
    for (;;) {
      const rows = store.db
        .prepare(`SELECT * FROM ${index} WHERE id>? ORDER BY id LIMIT 100`)
        .all(cursor);
      if (!rows.length) break;
      const documents = rows.map((row) => {
        if (index === "tasks") {
          const task = JSON.parse(String(row.data)) as Task;
          return {
            id: task.id,
            sessionId: task.sessionId,
            preset: task.preset,
            status: task.status,
            subject: task.subject.name,
          };
        }
        const messages = JSON.parse(String(row.messages_json)) as Message[];
        return {
          id: row.id,
          sessionId: row.session_id,
          seq: row.seq,
          text: messages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => m.content)
            .join("\n"),
        };
      });
      const { taskUid } = await request(
        `/indexes/${index}/documents?primaryKey=id`,
        documents,
      );
      for (;;) {
        const task = await request(`/tasks/${taskUid}`);
        if (task.status === "succeeded") break;
        if (!["enqueued", "processing"].includes(task.status))
          throw new Error(`Meilisearch task ${taskUid}: ${task.status}`);
        await delay(250);
      }
      cursor = String(rows.at(-1)!.id);
    }
  }
}
