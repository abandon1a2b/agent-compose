/** Execution contracts contain no business resource identifiers or transport details. */
export type ExecutionResult = { message: string; [key: string]: unknown };
export type ExecutionTarget = { label: string; simulated?: boolean };
/** The executor verified that the operation produced no side effect. */
export class TaskExecutionRejected extends Error {}

export interface TaskExecutor {
  target?: ExecutionTarget;
  /** Change this when the same binding gains an incompatible execution contract. */
  protocolVersion?: string;
  /** Return false only for read-only operations safe to discard and retry. */
  requiresConfirmation?: (taskType: string) => boolean;
  execute(
    taskType: string,
    input: import("./presets.ts").Draft,
    actor: { id: string; name: string },
    idempotencyKey: string,
  ): Promise<ExecutionResult>;
}
