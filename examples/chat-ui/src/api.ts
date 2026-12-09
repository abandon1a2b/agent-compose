import type { Card } from "../../../src/interactions.ts";
import type { ChatEvent, ChatInput, ChatOutput } from "../../../src/types.ts";

export type Image = { id: string; name: string; path: string };
export type Session = { sessionId: string; title: string };
export type Turn = {
  seq: number;
  requestId: string | null;
  replyToCardId: string | null;
  user: { text: string; images: Omit<Image, "path">[] };
  result: ChatOutput;
};
export type FormValues = Record<string, string | string[] | number | null>;
export type ChatRequest = Omit<ChatInput, "formReply" | "stream" | "requestId">;
export type Retry = { requestId: string; body: ChatRequest; images: Image[] };
export type Message = {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: Image[];
  result?: ChatOutput;
};
type StreamEvent = ChatEvent | { type: "done"; result: ChatOutput } | ({
  type: "error"; message: string;
} & ErrorDetails);
type ErrorDetails = { status?: number; fieldErrors?: Record<string, string>; code?: string };

export class ApiError extends Error {
  status?: number;
  fieldErrors?: Record<string, string>;
  code?: string;

  constructor(message: string, details: ErrorDetails) {
    super(message);
    Object.assign(this, details);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const data = await response.json();
  if (!response.ok) throw new ApiError(data.error ?? "请求失败", { ...data, status: response.status });
  return data;
}

export function jsonRequest(method: string, body: unknown): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function streamChat(
  path: string,
  body: object,
  signal: AbortSignal,
  onEvent: (event: ChatEvent) => void,
): Promise<ChatOutput> {
  const response = await fetch(path, { ...jsonRequest("POST", { ...body, stream: true }), signal });
  if (!response.ok) {
    const data = await response.json();
    throw new ApiError(data.error ?? "请求失败", { ...data, status: response.status });
  }

  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  function event(line: string) {
    if (!line.trim()) return;
    const data = JSON.parse(line) as StreamEvent;
    if (data.type === "done") return data.result;
    if (data.type === "error") throw new ApiError(data.message, data);
    onEvent(data);
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const result = event(line);
        if (result) return result;
      }
    }
    const result = event(buffer);
    if (result) return result;
    throw new Error("连接中断，本轮尚未确认完成");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function formSummary(fields: Pick<NonNullable<Card["fields"]>[number], "id" | "label">[], values: Record<string, unknown>) {
  return fields.filter(({ id }) => Object.hasOwn(values, id)).map(({ id, label }) => {
    const value = values[id];
    return `${label}：${Array.isArray(value) ? value.join("、") : (value ?? "")}`;
  }).join("\n");
}

export function turnMessages(turn: Turn): Message[] {
  let text = turn.user.text;
  if (turn.replyToCardId) {
    const { fields, values } = JSON.parse(text);
    text = formSummary(fields, values);
  }
  return [
    {
      id: `user-${turn.seq}`,
      role: "user",
      text,
      images: turn.user.images.map((image) => ({ ...image, path: "/images/" + encodeURIComponent(image.id) })),
    },
    assistantMessage(`assistant-${turn.seq}`, turn.result),
  ];
}

export function assistantMessage(id: string, result: ChatOutput): Message {
  return { id, role: "assistant", text: result.textParts?.join("\n\n") || result.reply, result };
}
