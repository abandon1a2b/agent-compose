import type { SqliteStore, TaskRow } from "../storage.ts";
import { HttpError } from "../types.ts";
import type { Task } from "./index.ts";

export type TaskState = Pick<SqliteStore,
  "taskRows" | "insertTask" | "saveTask" | "setCurrentTask" | "transaction">;

/** Tools share a temporary task state for one turn, including across handoffs. */
export function snapshotTasks(store: SqliteStore, sessionId: string) {
  const before = store.taskRows(sessionId);
  const original = new Map(before.map((row) => [row.id, row]));
  let rows = new Map(original);
  function assertSession(id: string) {
    if (id !== sessionId) throw new Error("任务快照仅适用于当前会话");
  }
  const state: TaskState = {
    taskRows: (id) => {
      assertSession(id);
      return [...rows.values()];
    },
    insertTask: (task) => {
      assertSession(task.sessionId);
      rows.set(task.id, { id: task.id, data: JSON.stringify(task), is_current: 0 });
    },
    saveTask: (task) => {
      assertSession(task.sessionId);
      const row = rows.get(task.id)!;
      rows.set(task.id, { ...row, data: JSON.stringify(task) });
    },
    setCurrentTask: (owner, id) => {
      assertSession(owner);
      for (const [taskId, row] of rows) {
        const current = Number(taskId === id);
        if (row.is_current !== current) rows.set(taskId, { ...row, is_current: current });
      }
    },
    transaction: (write) => {
      const previous = new Map(rows);
      try {
        return write();
      } catch (error) {
        rows = previous;
        throw error;
      }
    },
  };
  return {
    state,
    // Called inside the same SQLite transaction that commits the conversation.
    commit() {
      const latest = store.taskRows(sessionId);
      if (latest.length !== before.length || latest.some((row, i) =>
        row.id !== before[i].id || row.data !== before[i].data || row.is_current !== before[i].is_current))
        throw new HttpError(409, "任务状态已更新，请重试本轮", "task_state_conflict");
      for (const row of rows.values()) {
        const previous = original.get(row.id);
        if (previous?.data === row.data) continue;
        const task = JSON.parse(row.data) as Task;
        if (previous) store.saveTask(task);
        else store.insertTask(task);
      }
      const current = [...rows.values()].find((row) => row.is_current)?.id;
      if (current !== before.find((row) => row.is_current)?.id) store.setCurrentTask(sessionId, current);
    },
  };
}
