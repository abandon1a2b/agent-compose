import { renderInteraction } from "/interaction-ui.js";
const $ = (id) => document.getElementById(id);
const storageKey = "agent-harness-chat-state-v2";
let chats = [],
  selected,
  pending = null,
  registeredTools = [];
let retryDraft, sessionBefore, loadingSessions = false;
const formDrafts = {};
let streamText = "";
let attachments = [];
let uploading = false;
try {
  const state = JSON.parse(sessionStorage.getItem(storageKey) || "{}");
  selected = state.selected;
  retryDraft = state.retryDraft;
  Object.assign(formDrafts, state.formDrafts);
  if (retryDraft && !retryDraft.body.sessionId) {
    chats.push({
      id: retryDraft.chatId,
      title: [...retryDraft.body.message].slice(0, 25).join("") || "新对话",
      messages: [],
      preset: retryDraft.body.preset,
    });
  }
  if (state.session && state.session.sessionId === selected)
    chats.push({ ...state.session, id: selected, messages: [] });
} catch {}
function save() {
  for (const message of current()?.messages ?? []) {
    for (const card of message.result?.interactions ?? []) {
      if (card.kind !== "form") continue;
      if (card.status === "pending" && card.localValues) formDrafts[card.id] = card.localValues;
      else delete formDrafts[card.id];
    }
  }
  try {
    const chat = current();
    const session = chat?.sessionId ? { sessionId: chat.sessionId, title: chat.title } : undefined;
    sessionStorage.setItem(storageKey, JSON.stringify({ selected, session, retryDraft, formDrafts }));
  } catch {}
}
function current() {
  return chats.find((c) => c.id === selected);
}
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function error(text = "") {
  $("error").textContent = text;
  $("error").hidden = !text;
}

async function readJson(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "请求失败");
  return body;
}

function formSummary(fields, values) {
  return fields
    .filter(({ id }) => Object.hasOwn(values, id))
    .map(({ id, label }) => {
      const value = values[id];
      return `${label}：${Array.isArray(value) ? value.join("、") : (value ?? "")}`;
    })
    .join("\n");
}

function restoreTurn({ user, result, replyToCardId }) {
  let text = user.text;
  if (replyToCardId) {
    const { fields, values } = JSON.parse(text);
    text = formSummary(fields, values);
  }
  for (const card of result.interactions ?? []) {
    if (card.status === "pending") card.localValues = formDrafts[card.id];
  }
  return [
    {
      role: "user",
      text,
      images: user.images.map((file) => ({ ...file, path: "/images/" + encodeURIComponent(file.id) })),
    },
    { role: "assistant", text: result.textParts?.join("\n\n") || result.reply, result },
  ];
}

async function loadTurns(chat, appendOlder = false) {
  if (chat.loading) return;
  chat.loading = true;
  render();
  try {
    const cursor = appendOlder ? "?before=" + chat.turnBefore : "";
    const page = await readJson(`/sessions/${encodeURIComponent(chat.sessionId)}/turns${cursor}`);
    const messages = page.turns.flatMap(restoreTurn);
    chat.messages = appendOlder ? [...messages, ...chat.messages] : messages;
    chat.turnBefore = page.nextBefore;
    chat.loaded = true;
    if (retryDraft && page.turns.some((turn) => turn.requestId === retryDraft.requestId)) {
      const draft = chats.find((item) => item.id === retryDraft.chatId && !item.sessionId);
      if (draft) {
        chats = chats.filter((item) => item !== draft);
        if (selected === draft.id) selected = chat.id;
      }
      retryDraft = undefined;
      save();
    }
  } catch (e) {
    if (current() === chat) error(e.message);
  } finally {
    chat.loading = false;
    render();
  }
}

function selectChat(chat) {
  const changed = selected !== chat.id;
  selected = chat.id;
  error();
  if (changed) {
    $("input").value = "";
    $("compress").checked = false;
    attachments = [];
    renderAttachments();
  }
  save();
  render();
  $("sidebar").classList.remove("open");
  if (chat.sessionId && !chat.loaded) {
    void loadTurns(chat).then(() => {
      if (current() === chat) $("conversation").scrollTop = $("conversation").scrollHeight;
    });
  } else $("conversation").scrollTop = $("conversation").scrollHeight;
}

async function loadSessions() {
  if (loadingSessions) return;
  loadingSessions = true;
  render();
  try {
    const page = await readJson("/sessions" + (sessionBefore ? "?before=" + sessionBefore : ""));
    for (const item of page.sessions) {
      const cached = chats.find((chat) => chat.id === item.sessionId);
      if (cached) cached.title = item.title;
      else chats.push({ id: item.sessionId, sessionId: item.sessionId, title: item.title, messages: [] });
    }
    sessionBefore = page.nextBefore;
    const chat = current();
    if (chat?.sessionId && !chat.loaded && !pending) selectChat(chat);
  } catch (e) {
    error(e.message);
  } finally {
    loadingSessions = false;
    render();
  }
}

function render() {
  const chat = current();
  const showingChat = !!(chat?.messages.length || chat?.sessionId || chat?.loading);
  document.body.classList.toggle("empty", !showingChat);
  $("welcome").hidden = showingChat;
  $("history").replaceChildren();
  if (!chats.length)
    $("history").append(
      el("p", "从一个问题开始。\n对话会出现在这里。", "empty"),
    );
  for (const item of chats) {
    const button = el(
      "button",
      item.title,
      item.id === selected ? "active" : "",
    );
    button.disabled = !!pending || uploading;
    button.onclick = () => selectChat(item);
    $("history").append(button);
  }
  if (sessionBefore || loadingSessions) {
    const more = el("button", loadingSessions ? "正在读取会话…" : "更多会话");
    more.disabled = loadingSessions || !!pending;
    more.onclick = () => void loadSessions();
    $("history").append(more);
  }
  $("messages").replaceChildren();
  if (chat?.loading || chat?.turnBefore || (chat?.sessionId && !chat.loaded)) {
    const more = el("button", chat.loading ? "正在读取消息…" : chat.turnBefore ? "更早的消息" : "重新读取消息");
    more.disabled = !!pending || chat.loading;
    more.onclick = async () => {
      const conversation = $("conversation");
      const previousHeight = conversation.scrollHeight;
      const previousTop = conversation.scrollTop;
      await loadTurns(chat, !!chat.turnBefore);
      if (current() === chat) conversation.scrollTop = previousTop + conversation.scrollHeight - previousHeight;
    };
    $("messages").append(more);
  }
  for (const message of chat?.messages ?? []) {
    const box = el("article", undefined, `message ${message.role}`);
    if (message.role === "assistant")
      box.append(el("div", "◈  Harness", "author"));
    box.append(el("div", message.text, "content"));
    for (const file of message.images ?? []) {
      const img = el("img");
      img.src = file.path;
      img.alt = file.name;
      img.className = "message-image";
      box.append(img);
    }
    for (const card of message.result?.interactions ?? [])
      box.append(
        renderInteraction(card, {
          el,
          sessionId: chat.sessionId,
          send,
          save,
          submitForm: (card, values) =>
            send(
              formSummary(card.fields, values),
              undefined,
              {
                card,
                values,
                requestId: (card.replyRequestId ??= crypto.randomUUID()),
              },
            ),
          isBusy: () => !!pending || uploading,
        }),
      );
    if (message.result) {
      const r = message.result;
      const details = el("details", undefined, "trace");
      details.append(
        el(
          "summary",
          `${r.modelCalls} 次模型调用 · ${r.toolCalls.length} 次工具调用 · 压缩${r.compression.status === "compressed" ? "已完成" : r.compression.status === "failed" ? "失败，已回退" : "未执行"}`,
        ),
      );
      details.append(
        el(
          "pre",
          JSON.stringify(
            { toolCalls: r.toolCalls, compression: r.compression },
            null,
            2,
          ),
        ),
      );
      box.append(details);
    }
    $("messages").append(box);
  }
  if (pending) {
    const waiting = el("div", undefined, "waiting");
    waiting.append(
      el("i", undefined, "spinner"),
      el("span", "正在调用模型与工具，请稍候…"),
    );
    waiting.id = "stream-status";
    const partial = el("div", streamText, "message-text");
    partial.id = "stream-text";
    partial.style.whiteSpace = "pre-wrap";
    $("messages").append(waiting, partial);
  }
  $("send").hidden = !!pending;
  $("stop").hidden = !pending;
  $("send").disabled =
    uploading || !!chat?.loading || (!$("input").value.trim() && !attachments.length);
  $("new-chat").disabled = !!pending || uploading;
  $("attach").disabled = !!pending || uploading || !!chat?.loading;
  $("compress").disabled = !!pending;
  $("retry-chat").hidden = !retryDraft || retryDraft.chatId !== selected || !!pending || !!chat?.loading;
  $("session-info").textContent = chat?.sessionId ?? "尚未创建服务端会话";
  $("rename-session").hidden = !chat?.sessionId;
  $("context-info").replaceChildren();
  const info = chat?.messages.filter((m) => m.result).at(-1)
    ?.result.compression;
  if (info) {
    const metrics = el("div", undefined, "metrics");
    metrics.append(
      el(
        "div",
        `最近请求的上下文估算占用：${(info.afterRatio * 100).toFixed(2)}%`,
      ),
      el(
        "div",
        `${info.afterInputTokens.toLocaleString()} / ${info.inputBudgetTokens.toLocaleString()} tokens`,
      ),
      el(
        "div",
        `压缩触发 ${((info.triggerTokens / info.inputBudgetTokens) * 100).toFixed(0)}% · 目标 ${((info.targetTokens / info.inputBudgetTokens) * 100).toFixed(0)}%`,
      ),
    );
    const bar = el("div", undefined, "progress"),
      fill = el("i");
    fill.style.width = `${Math.min(100, info.afterRatio * 100)}%`;
    bar.append(fill);
    metrics.append(
      bar,
      el("small", "当前为估算值，非模型精确 usage；不包含本次新生成的回答。"),
    );
    $("context-info").append(metrics);
  }
}
async function send(text, preset, formReply) {
  if (pending || uploading || current()?.loading || (!formReply && !text.trim() && !attachments.length)) return;
  let chat = current();
  if (!chat) {
    chat = {
      id: crypto.randomUUID(),
      title: [...text.trim()].slice(0, 25).join("").trim() || "新对话",
      messages: [],
      preset,
    };
    chats.unshift(chat);
    selected = chat.id;
  }
  const force = $("compress").checked;
  const sentImages = formReply ? [] : [...attachments];
  const body = formReply
    ? { sessionId: chat.sessionId, requestId: formReply.requestId, values: formReply.values, stream: true }
    : {
        sessionId: chat.sessionId,
        message: text,
        stream: true,
        images: sentImages.map((file) => file.id),
        compress: force,
        preset: chat.sessionId ? undefined : chat.preset,
      };
  let isRetry = false;
  if (!formReply) {
    isRetry = retryDraft?.chatId === chat.id && JSON.stringify(retryDraft.body) === JSON.stringify(body);
    const requestId = isRetry ? retryDraft.requestId : crypto.randomUUID();
    retryDraft = { chatId: chat.id, requestId, body: { ...body }, images: sentImages };
    body.requestId = requestId;
    if (isRetry) chat.messages = chat.messages.filter((message) => message.requestId !== requestId);
  }
  const userEntry = { role: "user", text, images: sentImages };
  if (!formReply) userEntry.requestId = body.requestId;
  chat.messages.push(userEntry);
  if (!formReply) attachments = [];
  renderAttachments();
  if (!formReply) $("input").value = "";
  if (formReply) {
    formReply.card.fieldErrors = {};
    formReply.card.formError = "";
  }
  error();
  pending = new AbortController();
  streamText = "";
  save();
  render();
  $("conversation").scrollTop = $("conversation").scrollHeight;
  try {
    const response = await fetch(
      formReply ? `/interactions/${formReply.card.id}/reply` : "/chat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: pending.signal,
      },
    );
    if (!response.ok) {
      const body = await response.json();
      const e = new Error(body.error ?? "请求失败");
      e.status = response.status;
      e.fieldErrors = body.fieldErrors;
      e.code = body.code;
      throw e;
    }
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "",
      result;
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += done
          ? decoder.decode()
          : decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === "step_start") {
            if (streamText) streamText += "\n\n";
            if ($("stream-status"))
              $("stream-status").textContent = `模型第 ${event.step} 轮生成中…`;
            if ($("stream-text")) $("stream-text").textContent = streamText;
          }
          if (event.type === "text_delta") {
            streamText += event.text;
            if ($("stream-text")) $("stream-text").textContent = streamText;
          }
          if (event.type === "tool_start" && $("stream-status"))
            $("stream-status").textContent = `正在执行工具：${event.name}`;
          if (event.type === "error") {
            const e = new Error(event.message);
            e.status = event.status;
            e.fieldErrors = event.fieldErrors;
            e.code = event.code;
            throw e;
          }
          if (event.type === "done") result = event.result;
          $("conversation").scrollTop = $("conversation").scrollHeight;
        }
        if (done) break;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!result) throw new Error("响应流中断，本轮未确认完成");
    const needsHistory = isRetry || (chat.sessionId && !chat.loaded);
    const cached = chats.find((item) => item !== chat && item.sessionId === result.sessionId);
    if (!chat.sessionId) {
      chat.title = cached?.title ?? [...(text.trim() || "请查看这些图片")].slice(0, 25).join("").trim();
    }
    chat.sessionId = result.sessionId;
    chat.id = result.sessionId;
    chat.loaded = true;
    selected = chat.id;
    chats = [chat, ...chats.filter((item) => item !== chat && item !== cached)];
    if (!formReply) retryDraft = undefined;
    if (formReply) {
      formReply.card.status = "completed";
      formReply.card.values = formReply.values;
    }

    chat.messages.push({
      role: "assistant",
      text: result.textParts?.join("\n\n") || result.reply,
      result,
    });
    if (needsHistory) await loadTurns(chat);
    $("compress").checked = false;
    $("status").textContent = "回答已完成 · 已保存到会话历史";
  } catch (e) {
    const message =
      e.name === "AbortError"
        ? "已停止等待。可以重试同一条消息。"
        : e.message;
    if (formReply) {
      formReply.card.fieldErrors = e.fieldErrors ?? {};
      formReply.card.formError = message;
      for (const id of Object.keys(formReply.card.fieldErrors)) {
        if (formReply.card.optionLoads) delete formReply.card.optionLoads[id];
      }
      if (
        ["stale_interaction", "interaction_already_answered"].includes(e.code)
      )
        formReply.card.status = "expired";
      chat.messages = chat.messages.filter((m) => m !== userEntry);
    } else {
      chat.messages.push({
        role: "failed",
        text: message + (streamText ? "\n未完成的输出：" + streamText : ""),
        requestId: body.requestId,
      });
      if (e.code === "request_conflict") retryDraft = undefined;
      $("input").value = text;
      attachments = sentImages;
    }
    error(message);
    renderAttachments();
  } finally {
    pending = null;
    save();
    render();
    $("conversation").scrollTop = $("conversation").scrollHeight;
    $("input").focus();
  }
}
$("composer").onsubmit = (e) => {
  e.preventDefault();
  void send($("input").value.trim());
};
$("input").oninput = () => {
  $("send").disabled =
    uploading || !!current()?.loading || (!$("input").value.trim() && !attachments.length);
};
$("input").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send($("input").value.trim());
  }
};
$("stop").onclick = () => pending?.abort();
$("retry-chat").onclick = () => {
  if (!retryDraft || retryDraft.chatId !== selected) return;
  const { body, images } = retryDraft;
  $("compress").checked = body.compress;
  attachments = images;
  void send(body.message);
};
$("new-chat").onclick = () => {
  selected = undefined;
  error();
  $("input").value = "";
  $("compress").checked = false;
  attachments = [];
  renderAttachments();
  $("sidebar").classList.remove("open");
  save();
  render();
  $("input").focus();
};
$("menu").onclick = () => $("sidebar").classList.toggle("open");
$("conversation").onclick = () => $("sidebar").classList.remove("open");
$("close-tools").onclick = () => $("tools-dialog").close();
$("tools-dialog").onclick = (e) => {
  if (e.target === $("tools-dialog")) $("tools-dialog").close();
};
$("open-tools").onclick = async () => {
  $("session-title").value = current()?.title ?? "";
  $("rename-status").textContent = "";
  $("tools-dialog").showModal();
  $("tools-list").replaceChildren(el("p", "正在读取工具列表…", "muted"));
  try {
    const response = await fetch(
      "/tools" +
        (current()?.sessionId
          ? "?sessionId=" + encodeURIComponent(current().sessionId)
          : ""),
    );
    if (!response.ok) throw new Error("读取工具失败");
    registeredTools = await response.json();
    $("tool-count").textContent = registeredTools.length;
    $("tools-list").replaceChildren();
    for (const tool of registeredTools) {
      const details = el("details");
      details.append(
        el("summary", tool.name),
        el("p", tool.description, "muted"),
        el("pre", JSON.stringify(tool.parameters, null, 2)),
      );
      $("tools-list").append(details);
    }
  } catch (e) {
    $("tools-list").replaceChildren(el("p", e.message));
  }
};
$("rename-session").onsubmit = async (event) => {
  event.preventDefault();
  const chat = current();
  if (!chat?.sessionId) return;
  const button = $("rename-submit");
  button.disabled = true;
  try {
    const result = await readJson(`/sessions/${encodeURIComponent(chat.sessionId)}/title`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: $("session-title").value.trim() }),
    });
    chat.title = result.title;
    $("session-title").value = result.title;
    $("rename-status").textContent = "标题已保存";
    save();
    render();
  } catch (e) {
    $("rename-status").textContent = e.message;
  } finally {
    button.disabled = false;
  }
};
void loadSessions();
fetch("/health")
  .then(async (response) => {
    if (!response.ok) throw new Error();
    const health = await response.json();
    $("mode").textContent =
      health.modelMode === "deepseek" ? "DeepSeek" : "Mock 演示";
    $("connection").textContent = "服务已连接";
  })
  .catch(() => {
    $("mode").textContent = "离线";
    $("connection").textContent = "连接失败";
    error("无法连接本地服务，请检查 npm start 是否正在运行。");
  });

function renderAttachments() {
  const box = $("attachments");
  box.replaceChildren();
  for (const file of attachments) {
    const item = el("div");
    const image = el("img");
    image.src = file.path;
    image.alt = file.name;
    const remove = el("button", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `移除 ${file.name}`);
    remove.onclick = () => {
      attachments = attachments.filter((x) => x.id !== file.id);
      renderAttachments();
    };
    item.append(image, remove);
    box.append(item);
  }
  $("send").disabled =
    uploading || !!current()?.loading || (!$("input").value.trim() && !attachments.length);
}
$("attach").onclick = () => $("file-input").click();
$("file-input").onchange = () => {
  const files = [...$("file-input").files];
  $("file-input").value = "";
  void uploadFiles(files);
};
$("input").addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (files.length) {
    event.preventDefault();
    void uploadFiles(files);
  }
});
async function uploadFiles(files) {
  if (pending || uploading) return;
  if (attachments.length + files.length > 4) {
    error("每条消息最多4张图片");
    return;
  }
  uploading = true;
  render();
  renderAttachments();
  try {
    for (const file of files) {
      if (file.size > 2 * 1024 * 1024) throw new Error("单张图片上限2MB");
      const response = await fetch("/images", {
        method: "POST",
        headers: {
          "content-type": file.type,
          "x-file-name": encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      attachments.push(data);
    }
  } catch (e) {
    error(e.message);
  } finally {
    uploading = false;
    render();
    renderAttachments();
  }
}
fetch("/suggestions.json")
  .then((response) => {
    if (!response.ok) throw new Error("入口加载失败");
    return response.json();
  })
  .then((suggestions) => {
    for (const { label, prompt } of suggestions) {
      const button = el("button", label);
      button.onclick = () => void send(prompt);
      $("suggestions").append(button);
    }
  })
  .catch(() => error("入口加载失败"));
