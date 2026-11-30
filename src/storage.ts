import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Conversation } from "./compression.ts";
import type { Card } from "./interactions.ts";
import type { Task } from "./tasks/index.ts";
import { HttpError, type ChatOutput, type Message } from "./types.ts";

export class SqliteStore {
  readonly db: DatabaseSync;
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0,
        context_json TEXT NOT NULL DEFAULT '{"messages":[]}', context_task_id TEXT,
        FOREIGN KEY(id,context_task_id) REFERENCES tasks(session_id,id)
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
        is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0,1)),
        data TEXT NOT NULL CHECK(json_valid(data)), UNIQUE(session_id,id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS current_task ON tasks(session_id) WHERE is_current=1;
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
        seq INTEGER NOT NULL, start_task_id TEXT, end_task_id TEXT,
        messages_json TEXT NOT NULL, output_json TEXT NOT NULL,
        reply_to_card_id TEXT, reply_fingerprint TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(session_id,seq), UNIQUE(session_id,reply_to_card_id),
        FOREIGN KEY(session_id,start_task_id) REFERENCES tasks(session_id,id),
        FOREIGN KEY(session_id,end_task_id) REFERENCES tasks(session_id,id)
      );
    `);
    this.transaction(() => {
      if (!this.db.prepare("PRAGMA table_info(sessions)").all().some(row => row.name === "business_id"))
        this.db.exec("ALTER TABLE sessions ADD COLUMN business_id TEXT");
    });
  }
  transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  ensureSession(id: string) {
    this.db
      .prepare("INSERT INTO sessions(id) VALUES (?) ON CONFLICT DO NOTHING")
      .run(id);
  }
  session(id: string) {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id=?").get(id);
    return (
      row && {
        businessId: (row.business_id ?? undefined) as string | undefined,
        seq: Number(row.seq),
        taskId: row.context_task_id as string | null,
        context: JSON.parse(String(row.context_json)) as Conversation,
      }
    );
  }
  commit(
    id: string,
    seq: number,
    start: string | undefined,
    context: Conversation,
    messages: Message[],
    output: ChatOutput,
    form?: { id: string; fingerprint: string },
    onTurnCommit?: (output: ChatOutput) => void,
  ) {
    this.transaction(() => {
      this.ensureSession(id);
      const end = output.task?.id ?? null;
      const changed = this.db
        .prepare(
          "UPDATE sessions SET seq=seq+1,context_json=?,context_task_id=?,business_id=? WHERE id=? AND seq=? AND (seq=0 OR business_id IS ?)",
        )
        .run(JSON.stringify(context), end, output.businessId ?? null, id, seq, output.businessId ?? null);
      if (!changed.changes) throw new HttpError(409, "会话已更新，请重试");
      this.db
        .prepare(
          `INSERT INTO turns(id,session_id,seq,start_task_id,end_task_id,messages_json,output_json,reply_to_card_id,reply_fingerprint)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          randomUUID(),
          id,
          seq + 1,
          start ?? null,
          end,
          JSON.stringify(messages),
          JSON.stringify(output),
          form?.id ?? null,
          form?.fingerprint ?? null,
        );
      onTurnCommit?.(output);
    });
  }
  card(sessionId: string, id: string) {
    const row = this.db
      .prepare(
        `SELECT c.value FROM turns, json_each(output_json,'$.interactions') c
      WHERE session_id=? AND json_extract(c.value,'$.id')=? LIMIT 1`,
      )
      .get(sessionId, id);
    return row && { sessionId, card: JSON.parse(String(row.value)) as Card };
  }
  reply(sessionId: string, id: string) {
    const row = this.db
      .prepare(
        "SELECT reply_fingerprint,output_json FROM turns WHERE session_id=? AND reply_to_card_id=?",
      )
      .get(sessionId, id);
    return (
      row && {
        fingerprint: String(row.reply_fingerprint),
        output: JSON.parse(String(row.output_json)) as ChatOutput,
      }
    );
  }
  saveTask(task: Task) {
    this.db
      .prepare("UPDATE tasks SET data=? WHERE id=?")
      .run(JSON.stringify(task), task.id);
  }
}
