import type { Tool } from "../types.ts";

export const getCurrentTime: Tool = {
  name: "get_current_time",
  description: "从系统时钟获取当前 UTC 时间（ISO 8601）。回答现在几点或今天日期时使用。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length)
      throw new Error("get_current_time 参数必须是空对象 {}");
    return { utc: new Date().toISOString() };
  },
};
