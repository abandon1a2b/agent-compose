import type { Client } from "@larksuiteoapi/node-sdk";
import type { ChatEvent } from "../types.ts";

export type CardTransport = {
  create(): Promise<string>;
  send(id: string, messageId: string, uuid: string): Promise<void>;
  write(
    id: string,
    text: string,
    sequence: number,
    final: boolean,
  ): Promise<void>;
};

export function feishuCards(client: Client): CardTransport {
  const card = (text: string, streaming: boolean) => ({
    schema: "2.0",
    config: { streaming_mode: streaming, update_multi: true },
    body: {
      elements: [{ tag: "markdown", element_id: "answer", content: text }],
    },
  });
  return {
    async create() {
      const r = await client.cardkit.v1.card.create({
        data: {
          type: "card_json",
          data: JSON.stringify(card("正在回答…", true)),
        },
      });
      if (r.code !== 0 || !r.data?.card_id) throw Error("创建流式卡片失败");
      return r.data.card_id;
    },
    async send(id, messageId, uuid) {
      const r = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "interactive",
          content: JSON.stringify({ type: "card", data: { card_id: id } }),
          uuid,
        },
      });
      if (r.code !== 0) throw Error("发送卡片失败");
    },
    async write(id, text, sequence, final) {
      if (final) {
        const closed = await client.cardkit.v1.card.settings({
          path: { card_id: id },
          data: {
            settings: JSON.stringify({ config: { streaming_mode: false } }),
            sequence: sequence - 1,
          },
        });
        if (closed.code !== 0) throw Error("结束流式模式失败");
      }
      const r = final
        ? await client.cardkit.v1.card.update({
            path: { card_id: id },
            data: {
              sequence,
              card: {
                type: "card_json",
                data: JSON.stringify(card(text, false)),
              },
            },
          })
        : await client.cardkit.v1.cardElement.content({
            path: { card_id: id, element_id: "answer" },
            data: { sequence, content: text },
          });
      if (r.code !== 0) throw Error("更新卡片失败");
    },
  };
}

// Coalesce deltas without blocking the model callback. Only one update may be in flight.
export function streamAnswer(write: (text: string) => Promise<void>) {
  let buffer = "",
    published = "",
    pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!buffer || pending || buffer === published) return;
    const snapshot = buffer;
    pending = write(snapshot)
      .then(() => {
        published = snapshot;
      })
      .catch(() => {})
      .finally(() => {
        pending = undefined;
      });
  }, 400);
  return {
    emit(event: ChatEvent) {
      if (event.type === "step_start") buffer = "";
      if (event.type === "text_delta") buffer += event.text;
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
