import { randomUUID } from "node:crypto";
import type { ExecutionResult } from "../../src/tasks/executor.ts";
class MockTaskExecutor {
  readonly mode = "mock" as const;
  private results = new Map<string, ExecutionResult>();
  async execute(preset: string, _draft: unknown, _actor: unknown, key: string) {
    if (!this.results.has(key))
      this.results.set(key, {
        mock: true,
        executionId: `mock-${preset}-${randomUUID()}`,
        message: "模拟执行成功，未写入任何真实业务系统",
      });
    return structuredClone(this.results.get(key)!);
  }
}
import type { TaskExecutor } from "../../src/tasks/executor.ts";
export function mockExecutor(): TaskExecutor {
  const executor = new MockTaskExecutor();
  return {
    target: { label: "测试执行器", simulated: true },
    requiresConfirmation: () => true,
    execute: executor.execute.bind(executor),
  };
}
