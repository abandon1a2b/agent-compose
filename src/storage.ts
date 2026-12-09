import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Conversation } from "./compression.ts";
import type { Card } from "./interactions.ts";
import type { Task } from "./tasks/index.ts";
import { HttpError, type ChatOutput, type Message } from "./types.ts";
import { attachmentLabel } from "./images.ts";

function visibleMessage(content: string, hasImages: boolean) {
  const suffix = hasImages ? content.lastIndexOf(attachmentLabel) : -1;
  return suffix < 0 ? content : content.slice(0, suffix);
}

export type TaskRow = { id: string; data: string; is_current: number };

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
      CREATE TABLE IF NOT EXISTS session_titles (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        title TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_requests (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        fingerprint TEXT NOT NULL,
        turn_id TEXT UNIQUE REFERENCES turns(id)
      );
    `);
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
        seq: Number(row.seq),
        taskId: row.context_task_id as string | null,
        context: JSON.parse(String(row.context_json)) as Conversation,
      }
    );
  }
  claimChatRequest(requestId: string, fingerprint: string, sessionId?: string) {
    return this.transaction(() => {
      const previous = this.db.prepare(
        `SELECT r.session_id, r.fingerprint, t.output_json
         FROM chat_requests r LEFT JOIN turns t ON t.id=r.turn_id WHERE r.id=?`,
      ).get(requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new HttpError(409, "此 requestId 已用于其他请求", "request_conflict");
        return {
          sessionId: String(previous.session_id),
          output: previous.output_json === null
            ? undefined
            : JSON.parse(String(previous.output_json)) as ChatOutput,
        };
      }
      if (sessionId && !this.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId))
        throw new HttpError(404, "会话不存在");
      const id = sessionId ?? randomUUID();
      this.ensureSession(id);
      this.db.prepare("INSERT INTO chat_requests(id,session_id,fingerprint) VALUES (?,?,?)")
        .run(requestId, id, fingerprint);
      return { sessionId: id };
    });
  }
  commit(
    id: string,
    seq: number,
    start: string | undefined,
    context: Conversation,
    messages: Message[],
    output: ChatOutput,
    form?: { id: string; fingerprint: string },
    requestId?: string,
    saveTasks?: () => void,
  ) {
    this.transaction(() => {
      this.ensureSession(id);
      saveTasks?.();
      const end = output.task?.id ?? null;
      const changed = this.db
        .prepare(
          "UPDATE sessions SET seq=seq+1,context_json=?,context_task_id=? WHERE id=? AND seq=?",
        )
        .run(JSON.stringify(context), end, id, seq);
      if (!changed.changes) throw new HttpError(409, "会话已更新，请重试");
      const turnId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO turns(id,session_id,seq,start_task_id,end_task_id,messages_json,output_json,reply_to_card_id,reply_fingerprint)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          turnId,
          id,
          seq + 1,
          start ?? null,
          end,
          JSON.stringify(messages),
          JSON.stringify(output),
          form?.id ?? null,
          form?.fingerprint ?? null,
        );
      if (requestId !== undefined) {
        const request = this.db.prepare(
          "UPDATE chat_requests SET turn_id=? WHERE id=? AND session_id=? AND turn_id IS NULL",
        ).run(turnId, requestId, id);
        if (!request.changes) throw new HttpError(409, "请求已完成，请重试");
      }
    });
  }
  listSessions(before: number | null, limit: number) {
    const rows = this.db.prepare(
      `SELECT latest.rowid AS cursor, s.id, s.seq, latest.created_at,
         titles.title, json_extract(first.messages_json,'$[0].content') AS first_message,
         json_array_length(first.messages_json,'$[0].images') AS image_count
       FROM turns latest JOIN sessions s ON s.id=latest.session_id AND s.seq=latest.seq
       JOIN turns first ON first.session_id=s.id AND first.seq=1
       LEFT JOIN session_titles titles ON titles.session_id=s.id
       WHERE latest.rowid < coalesce(?,9223372036854775807)
       ORDER BY latest.rowid DESC LIMIT ?`,
    ).all(before, limit + 1);
    const page = rows.slice(0, limit);
    return {
      sessions: page.map((row) => ({
        sessionId: String(row.id),
        title: row.title ?? (
          [...visibleMessage(String(row.first_message ?? ""), Number(row.image_count) > 0).trim()]
            .slice(0, 25).join("").trim() || "新对话"
        ),
        turnCount: Number(row.seq),
        updatedAt: String(row.created_at),
      })),
      nextBefore: rows.length > limit ? Number(page.at(-1)?.cursor) : null,
    };
  }
  renameSession(sessionId: string, title: string) {
    const result = this.db.prepare(
      `INSERT INTO session_titles(session_id,title)
       SELECT id,? FROM sessions WHERE id=? AND seq>0
       ON CONFLICT(session_id) DO UPDATE SET title=excluded.title`,
    ).run(title, sessionId);
    if (!result.changes) throw new HttpError(404, "会话不存在");
    return { sessionId, title };
  }
  listTurns(sessionId: string, before: number | null, limit: number) {
    if (!this.db.prepare("SELECT id FROM sessions WHERE id=? AND seq>0").get(sessionId))
      throw new HttpError(404, "会话不存在");
    const rows = this.db.prepare(
      `SELECT t.seq, t.created_at, r.id AS request_id, t.output_json,
         t.reply_to_card_id, json_extract(t.messages_json,'$[0].content') AS content,
         (SELECT json_group_array(json_object('id',json_extract(value,'$.id'),'name',json_extract(value,'$.name')))
          FROM json_each(t.messages_json,'$[0].images')) AS images
       FROM turns t LEFT JOIN chat_requests r ON r.turn_id=t.id
       WHERE t.session_id=? AND t.seq < coalesce(?,9223372036854775807)
       ORDER BY t.seq DESC LIMIT ?`,
    ).all(sessionId, before, limit + 1);
    const page = rows.slice(0, limit);
    const turns = page.reverse().map((row) => {
      const images = JSON.parse(String(row.images)) as { id: string; name: string }[];
      return {
        seq: Number(row.seq),
        createdAt: String(row.created_at),
        requestId: row.request_id as string | null,
        replyToCardId: row.reply_to_card_id as string | null,
        user: { text: visibleMessage(String(row.content ?? ""), images.length > 0), images },
        result: JSON.parse(String(row.output_json)) as ChatOutput,
      };
    });
    const cards = turns.flatMap((turn) => turn.result.interactions ?? []);
    const completedForms = this.db.prepare(
      `SELECT reply_to_card_id, reply_fingerprint FROM turns WHERE session_id=?
       AND reply_to_card_id IN (SELECT value FROM json_each(?))`,
    ).all(sessionId, JSON.stringify(cards.filter((card) => card.kind === "form").map(({ id }) => id)));
    const forms = new Map(completedForms.map((row) => [
      row.reply_to_card_id, JSON.parse(String(row.reply_fingerprint)) as Card["values"],
    ]));
    const storedTasks = this.db.prepare(
      `SELECT id,data FROM tasks WHERE session_id=? AND id IN (SELECT value FROM json_each(?))`,
    ).all(sessionId, JSON.stringify(cards.filter((card) => card.kind === "confirmation").map(({ taskId }) => taskId)));
    const tasks = new Map(storedTasks.map((row) => [row.id, JSON.parse(String(row.data)) as Task]));
    for (const card of cards) {
      if (card.kind === "form" && forms.has(card.id)) {
        card.status = "completed";
        card.values = forms.get(card.id);
      }
      const task = card.kind === "confirmation" ? tasks.get(card.taskId ?? "") : undefined;
      if (task?.status === "succeeded" && task.version === card.version) {
        card.status = "completed";
        card.result = task.result;
      }
      if (task && task.version === card.version) {
        if (task.status === "executing" || task.status === "execution_unknown")
          card.executionStatus = task.status;
        if (task.status === "failed" && task.requiresConfirmation && task.presetVersion === undefined)
          card.executionStatus = "execution_unknown";
      }
    }
    return { turns, nextBefore: rows.length > limit ? turns[0].seq : null };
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
  taskRows(sessionId: string): TaskRow[] {
    return this.db.prepare("SELECT id,data,is_current FROM tasks WHERE session_id=? ORDER BY rowid")
      .all(sessionId) as TaskRow[];
  }
  insertTask(task: Task) {
    this.ensureSession(task.sessionId);
    this.db.prepare("INSERT INTO tasks(id,session_id,data) VALUES (?,?,?)")
      .run(task.id, task.sessionId, JSON.stringify(task));
  }
  setCurrentTask(sessionId: string, id?: string) {
    this.db.prepare("UPDATE tasks SET is_current=0 WHERE session_id=? AND is_current=1").run(sessionId);
    if (id) this.db.prepare("UPDATE tasks SET is_current=1 WHERE session_id=? AND id=?").run(sessionId, id);
  }
}
