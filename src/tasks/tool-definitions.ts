export function startTaskDefinition(presets: string[]) {
  return {
    name: "start_task",
    control: "handoff" as const,
    description: "用户明确要求换任务或新发一份时创建新任务，原草稿保留但旧交互失效；不复制原草稿。",
    parameters: {
      type: "object",
      properties: {
        preset: { type: "string", ...(presets.length ? { enum: presets } : {}) },
      },
      required: ["preset"],
      additionalProperties: false,
    },
  };
}

export function resumeTaskDefinition() {
  return {
    name: "resume_task",
    control: "handoff" as const,
    description: "用户明确要求回到以前任务时恢复已暂停任务；仍需重新确认。",
    parameters: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  };
}

export function getTaskDefinition() {
  return {
    name: "get_task",
    description: "读取本会话任务、草稿、版本、缺失字段及状态。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  };
}

export function updateDraftDefinition(properties?: Record<string, unknown>) {
  return {
    name: "update_draft",
    description: "仅将用户已提供的事实和整理后的内容写入草稿；禁止编造事实或工具参数。修改后必须重新预览确认。",
    parameters: {
      type: "object",
      properties: {
        version: { type: "integer" },
        patch: properties
          ? { type: "object", properties, additionalProperties: false }
          : { type: "object", description: "字段和约束由当前任务预设决定。" },
      },
      required: ["version", "patch"],
      additionalProperties: false,
    },
  };
}
