import {
  feishuCards,
  streamAnswer,
  type CardTransport,
} from "./feishu-cards.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  Client,
  EventDispatcher,
  LoggerLevel,
  WSClient,
} from "@larksuiteoapi/node-sdk";
import type { SqliteStore } from "../storage.ts";
import type { ChatHandler } from "../types.ts";

type MessageEvent = {
  app_id?: string;
  tenant_key?: string;
  sender: {
    sender_type: string;
    tenant_key?: string;
    sender_id?: { open_id?: string };
  };
  message: {
    chat_type: string;
    message_type: string;
    chat_id: string;
    message_id: string;
    content: string;
    mentions?: { key: string; id: { open_id?: string } }[];
  };
};
type Pending = {
  id: number;
  session_id: string;
  message_id: string;
  text: string;
  answer: string | null;
  reply_uuid: string;
  attempts: number;
  card_id: string | null;
  card_sent: number;
  fixed_reply: number;
  text_only: number;
};

export function feishuInbox(
  store: SqliteStore,
  appId: string,
  businessId: string,
  chat: ChatHandler,
  reply: (messageId: string, answer: string, uuid: string) => Promise<void>,
  timeoutMs: number,
  allowedGroupIds: readonly string[],
  botOpenId: () => string | undefined,
  options: {
    allowedUserIds?: readonly string[];
    cards?: CardTransport;
    approver?: string;
    notify?: (approver: string, text: string, uuid: string) => Promise<void>;
  } = {},
) {
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS feishu_group_approvals (
      app TEXT NOT NULL, business TEXT NOT NULL, tenant TEXT NOT NULL, chat TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'pending', notified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(app,business,tenant,chat)
    );
    CREATE TABLE IF NOT EXISTS feishu_chats (
      app TEXT NOT NULL, tenant TEXT NOT NULL, chat TEXT NOT NULL, business TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id), PRIMARY KEY(app,tenant,chat,business)
    );
    CREATE TABLE IF NOT EXISTS feishu_messages (
      id INTEGER PRIMARY KEY, app TEXT NOT NULL, tenant TEXT NOT NULL, message_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id), text TEXT NOT NULL, answer TEXT, reply_uuid TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(app,tenant,message_id)
    );
    CREATE INDEX IF NOT EXISTS feishu_pending ON feishu_messages(session_id,id) WHERE sent=0;
  `);
  if (
    !db
      .prepare("PRAGMA table_info(feishu_messages)")
      .all()
      .some((col) => col.name === "mentioned_group")
  )
    db.exec("ALTER TABLE feishu_messages ADD COLUMN mentioned_group TEXT");
  for (const [column, definition] of [
    ["card_id", "TEXT"],
    ["private_sender", "TEXT"],
    ["private_message", "INTEGER NOT NULL DEFAULT 0"],
    ["text_only", "INTEGER NOT NULL DEFAULT 0"],
    ["fixed_reply", "INTEGER NOT NULL DEFAULT 0"],
    ["card_sent", "INTEGER DEFAULT 0"],
    ["card_sequence", "INTEGER DEFAULT 0"],
  ]) {
    if (
      !db
        .prepare("PRAGMA table_info(feishu_messages)")
        .all()
        .some((col) => col.name === column)
    )
      db.exec(`ALTER TABLE feishu_messages ADD COLUMN ${column} ${definition}`);
  }
  function receive(event: MessageEvent) {
    const { message, sender } = event;
    const tenant = event.tenant_key || sender.tenant_key;
    if (
      (event.app_id && event.app_id !== appId) ||
      !tenant ||
      sender.sender_type !== "user" ||
      message.message_type !== "text" ||
      !message.chat_id ||
      !message.message_id
    )
      return;
    const privateMessage = message.chat_type === "p2p";
    if (!privateMessage && message.chat_type !== "group") return;
    let text = JSON.parse(message.content)?.text;
    if (typeof text !== "string") return;
    text = text.trim();
    if (privateMessage && text === "/whoami" && sender.sender_id?.open_id) {
      const uuid = createHash("sha256")
        .update(JSON.stringify([appId, tenant, message.message_id]))
        .digest("hex")
        .slice(0, 32);
      return reply(
        message.message_id,
        `你在当前机器人应用下的 open_id：${sender.sender_id.open_id}`,
        uuid,
      );
    }
    const match =
      privateMessage && /^(批准|拒绝)\s+([0-9a-f-]{36})$/u.exec(text);
    if (match) {
      if (options.approver && sender.sender_id?.open_id === options.approver)
        db.prepare(
          "UPDATE feishu_group_approvals SET state=? WHERE app=? AND business=? AND tenant=? AND token=? AND state='pending'",
        ).run(
          match[1] === "批准" ? "approved" : "denied",
          appId,
          businessId,
          tenant,
          match[2],
        );
      return;
    }
    const privateSender = privateMessage
      ? sender.sender_id?.open_id
      : undefined;
    let statusReply: string | undefined;
    if (
      privateMessage &&
      (!privateSender || !options.allowedUserIds?.includes(privateSender))
    ) {
      statusReply = privateSender
        ? `你好！你的私聊问答尚未开通。请把下面的用户 ID 发给机器人管理员。\n你的 open_id：${privateSender}\n管理员请在 configs/local.yaml 的 application.feishu.allowedUserIds 列表中添加此 ID。配置生效后，再发一条消息即可提问。`
        : "你好！暂时无法从这条私信识别你的用户 ID，请联系机器人管理员检查飞书消息事件配置。";
    }
    if (!privateMessage) {
      const openId = botOpenId();
      if (!openId) return;
      const mentions = message.mentions?.filter((m) => m.id.open_id === openId);
      if (!mentions?.length) return;
      for (const m of mentions) text = text.replaceAll(m.key, "").trim();
    }
    if (!privateMessage && !allowedGroupIds.includes(message.chat_id)) {
      if (options.approver)
        db.prepare(
          "INSERT INTO feishu_group_approvals(app,business,tenant,chat,token) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
        ).run(appId, businessId, tenant, message.chat_id, randomUUID());
      const approval = db
        .prepare(
          "SELECT state FROM feishu_group_approvals WHERE app=? AND business=? AND tenant=? AND chat=?",
        )
        .get(appId, businessId, tenant, message.chat_id);
      if (approval?.state !== "approved") {
        if (!options.approver)
          console.info("飞书群等待本地授权，chat_id:", message.chat_id);
        statusReply =
          approval?.state === "denied"
            ? "本群的问答授权申请已被拒绝，请联系管理员。"
            : options.approver
              ? "本群正在等待管理员授权。批准后，请再次 @ 我提问。"
              : "本群尚未开通问答，请联系管理员授权。";
        statusReply += `\n当前群的 chat_id：${message.chat_id}\n如需手动开通，请管理员在 configs/local.yaml 的 application.feishu.allowedGroupIds 列表中添加此 ID。配置生效后，再 @ 我即可提问。`;
      }
    }
    if (!text && !statusReply)
      statusReply = privateMessage
        ? "我在。请写下你的问题。"
        : "我在。请 @ 我并写下你的问题。";
    store.transaction(() => {
      if (
        db
          .prepare(
            "SELECT 1 FROM feishu_messages WHERE app=? AND tenant=? AND message_id=?",
          )
          .get(appId, tenant, message.message_id)
      )
        return;
      const existing = db
        .prepare(
          "SELECT session_id FROM feishu_chats WHERE app=? AND tenant=? AND chat=? AND business=?",
        )
        .get(appId, tenant, message.chat_id, businessId);
      const sessionId = existing ? String(existing.session_id) : randomUUID();
      if (!existing) {
        db.prepare("INSERT INTO sessions(id,business_id) VALUES (?,?)").run(
          sessionId,
          businessId,
        );
        db.prepare("INSERT INTO feishu_chats VALUES (?,?,?,?,?)").run(
          appId,
          tenant,
          message.chat_id,
          businessId,
          sessionId,
        );
      }
      db.prepare(
        "INSERT INTO feishu_messages(app,tenant,message_id,session_id,text,reply_uuid,mentioned_group,answer,fixed_reply,private_message,private_sender) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        appId,
        tenant,
        message.message_id,
        sessionId,
        statusReply ? "" : text,
        randomUUID(),
        privateMessage ? null : message.chat_id,
        statusReply ?? null,
        statusReply ? 1 : 0,
        privateMessage ? 1 : 0,
        privateSender ?? null,
      );
    });
  }
  let running = false;
  let recipientInvalid = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      if (options.approver && options.notify && !recipientInvalid) {
        const request = db
          .prepare(
            "SELECT * FROM feishu_group_approvals WHERE app=? AND business=? AND state='pending' AND notified<=? ORDER BY rowid LIMIT 1",
          )
          .get(appId, businessId, Date.now());
        if (request) {
          const token = String(request.token);
          db.prepare(
            "UPDATE feishu_group_approvals SET notified=? WHERE token=?",
          ).run(Date.now() + 60000, token);
          try {
            await options.notify(
              options.approver,
              `群请求使用 ${businessId} 问答。请核对群 ID：${request.chat}。\n批准：回复「批准 ${token}」\n拒绝：回复「拒绝 ${token}」`,
              token,
            );
            db.prepare(
              "UPDATE feishu_group_approvals SET notified=? WHERE token=?",
            ).run(Number.MAX_SAFE_INTEGER, token);
          } catch (error) {
            const failure = error as {
              code?: unknown;
              response?: { data?: { code?: unknown } };
            } | null;
            if (
              Number(failure?.response?.data?.code ?? failure?.code) ===
              99992361
            ) {
              recipientInvalid = true;
              console.error(
                "飞书审批人 open_id 属于其他应用。请私聊当前机器人发送 /whoami，更新 .env 的 FEISHU_APPROVER_OPEN_ID 后重启。待审批申请已保留。",
              );
            } else console.error("飞书审批通知发送失败，将重试");
          }
        }
      }
      for (;;) {
        const row = db
          .prepare(
            `SELECT m.* FROM feishu_messages m JOIN feishu_chats c ON c.session_id=m.session_id
          WHERE m.app=? AND c.business=? AND (m.fixed_reply=1 OR (m.private_message=1 AND m.private_sender IN (SELECT value FROM json_each(?))) OR (m.private_message=0 AND (m.mentioned_group IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM feishu_group_approvals g WHERE g.app=m.app AND g.tenant=m.tenant AND g.business=c.business AND g.chat=m.mentioned_group AND g.state='approved')))) AND m.sent=0 AND m.attempts<5 AND m.retry_at<=?
          AND NOT EXISTS (SELECT 1 FROM feishu_messages older WHERE older.session_id=m.session_id AND older.private_sender IS m.private_sender AND older.mentioned_group IS m.mentioned_group AND older.fixed_reply=m.fixed_reply AND older.id<m.id AND older.sent=0 AND older.attempts<5)
          ORDER BY m.id LIMIT 1`,
          )
          .get(
            appId,
            businessId,
            JSON.stringify(options.allowedUserIds ?? []),
            JSON.stringify(allowedGroupIds),
            Date.now(),
          ) as Pending | undefined;
        if (!row) break;
        let stream: ReturnType<typeof streamAnswer> | undefined;
        try {
          const cards =
            row.fixed_reply || row.text_only ? undefined : options.cards;
          let cardId = row.card_id;
          if (cards && !cardId) {
            try {
              cardId = await cards.create();
            } catch {
              // No card has been sent. Persist the transport choice before answering.
              db.prepare(
                "UPDATE feishu_messages SET text_only=1 WHERE id=?",
              ).run(row.id);
              console.warn("飞书卡片创建失败，本条消息改用文本回复");
            }
            if (cardId)
              db.prepare("UPDATE feishu_messages SET card_id=? WHERE id=?").run(
                cardId,
                row.id,
              );
          }
          if (cards && cardId && !row.card_sent) {
            await cards.send(cardId, row.message_id, row.reply_uuid);
            db.prepare("UPDATE feishu_messages SET card_sent=1 WHERE id=?").run(
              row.id,
            );
          }
          const writeCard = async (text: string, final: boolean) => {
            const seq = db
              .prepare(
                "UPDATE feishu_messages SET card_sequence=card_sequence+2 WHERE id=? RETURNING card_sequence",
              )
              .get(row.id)!;
            await cards!.write(cardId!, text, Number(seq.card_sequence), final);
          };
          let answer = row.answer;
          if (answer === null) {
            if (cardId && cards)
              stream = streamAnswer((text) => writeCard(text, false));
            const output = await chat(
              {
                sessionId: row.session_id,
                businessId,
                message: row.text,
                onTurnCommit: (result) => {
                  db.prepare(
                    "UPDATE feishu_messages SET answer=?,attempts=0 WHERE id=?",
                  ).run(result.reply, row.id);
                },
              },
              AbortSignal.timeout(timeoutMs),
              stream?.emit,
            );
            answer = output.reply;
          }
          await stream?.stop();
          if (cardId && cards) await writeCard(answer, true);
          else await reply(row.message_id, answer, row.reply_uuid);
          db.prepare("UPDATE feishu_messages SET sent=1 WHERE id=?").run(
            row.id,
          );
        } catch {
          await stream?.stop();
          db.prepare(
            "UPDATE feishu_messages SET attempts=attempts+1,retry_at=? WHERE id=?",
          ).run(Date.now() + 5000 * 2 ** row.attempts, row.id);
          console.error("飞书回复处理失败，已记录重试状态", row.id);
        }
      }
    } finally {
      running = false;
    }
  }
  return { receive, drain };
}

export function startFeishu(
  store: SqliteStore,
  businessId: string,
  chat: ChatHandler,
  timeoutMs: number,
  allowedGroupIds: readonly string[] = [],
  allowedUserIds: readonly string[] = [],
) {
  const appId = process.env.FEISHU_APP_ID?.trim(),
    appSecret = process.env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret)
    throw new Error("请在 .env 配置 FEISHU_APP_ID 和 FEISHU_APP_SECRET");
  const options = { appId, appSecret, loggerLevel: LoggerLevel.fatal };
  const client = new Client(options);
  let openId: string | undefined;
  let identityRequest: Promise<void> | undefined;
  function resolveIdentity() {
    if (!identityRequest)
      identityRequest = client
        .request({ method: "GET", url: "/open-apis/bot/v3/info" })
        .then((result) => {
          if (!result.bot?.open_id) throw new Error("无法识别机器人");
          openId = result.bot.open_id;
        })
        .finally(() => {
          identityRequest = undefined;
        });
    return identityRequest;
  }
  const inbox = feishuInbox(
    store,
    appId,
    businessId,
    chat,
    async (messageId, answer, uuid) => {
      const result = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "text",
          content: JSON.stringify({ text: answer }),
          uuid,
        },
      });
      if (result.code !== 0) throw new Error("飞书回复失败");
    },
    timeoutMs,
    allowedGroupIds,
    () => openId,
    {
      allowedUserIds,
      cards: feishuCards(client),
      approver: process.env.FEISHU_APPROVER_OPEN_ID?.trim(),
      async notify(approver, text, uuid) {
        const r = await client.im.v1.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: approver,
            msg_type: "text",
            content: JSON.stringify({ text }),
            uuid,
          },
        });
        if (r.code !== 0)
          throw Object.assign(Error("审批通知发送失败"), { code: r.code });
      },
    },
  );
  const ws = new WSClient({
    ...options,
    handshakeTimeoutMs: 15000,
    onReady: () => console.info("飞书长连接已就绪", businessId),
    onError: () =>
      console.error("飞书长连接未能建立，请检查应用凭证与长连接配置"),
  });
  const dispatcher = new EventDispatcher({
    loggerLevel: LoggerLevel.fatal,
  }).register({
    "im.message.receive_v1": async (event) => {
      if (event.message.chat_type === "group" && !openId)
        await resolveIdentity();
      await inbox.receive(event);
    },
  });
  void ws
    .start({ eventDispatcher: dispatcher })
    .catch(() => console.error("飞书长连接启动失败"));
  const timer = setInterval(
    () => void inbox.drain().catch(() => console.error("飞书收件箱读取失败")),
    500,
  );
  return {
    status: () => ws.getConnectionStatus().state,
    close: () => {
      clearInterval(timer);
      ws.close({ force: true });
    },
  };
}
