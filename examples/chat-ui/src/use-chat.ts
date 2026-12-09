import { useEffect, useRef, useState } from "react";
import type { Card } from "../../../src/interactions.ts";
import type { ChatEvent } from "../../../src/types.ts";
import type { ProfileDetail } from "../../profiles/content.ts";
import {
  ApiError, api, assistantMessage, formSummary, jsonRequest, streamChat, turnMessages,
  type ChatRequest, type FormValues, type Image, type Message, type Retry, type Session, type Turn,
} from "./api";

const storageKey = "agent-harness-chat-state-v2";
const pageQuery = (before?: number | null) => before ? "?before=" + before : "";

function readBrowserState(): { session?: Session; retryDraft?: Retry; formDrafts?: Record<string, FormValues> } {
  try {
    return JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

export function useChat(profileEntry?: string) {
  const [initial] = useState(readBrowserState);
  const initialSession = profileEntry ? undefined : initial.session;
  const initialRetry = !profileEntry && initial.retryDraft?.body.sessionId === initialSession?.sessionId
    ? initial.retryDraft : undefined;
  const [sessions, setSessions] = useState<Session[]>(initialSession ? [initialSession] : []);
  const [sessionId, setSessionId] = useState(initialSession?.sessionId);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState(profileEntry === "new"
    ? "请帮我创建个人展示页。我的资料：" : initialRetry?.body.message ?? "");
  const [images, setImages] = useState<Image[]>(initialRetry?.images ?? []);
  const [compress, setCompress] = useState(initialRetry?.body.compress ?? false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{ user: Message; text: string; label: string }>();
  const [uploading, setUploading] = useState(false);
  const [retry, setRetry] = useState(initial.retryDraft);
  const [sessionsBefore, setSessionsBefore] = useState<number | null>();
  const [turnsBefore, setTurnsBefore] = useState<number | null>(null);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const [loadingTurns, setLoadingTurns] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [health, setHealth] = useState<"loading" | "offline" | "deepseek" | "mock">("loading");
  const [suggestions, setSuggestions] = useState<{ label: string; prompt: string }[]>([]);
  const active = useRef<AbortController | null>(null);
  const historyLoad = useRef<AbortController | null>(null);
  const formDrafts = useRef(initial.formDrafts ?? {});
  const session = sessions.find((item) => item.sessionId === sessionId);

  function persist(nextRetry = retry, nextSession = session) {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({
        selected: nextSession?.sessionId,
        session: nextSession,
        retryDraft: nextRetry,
        formDrafts: formDrafts.current,
      }));
    } catch {}
  }

  async function loadSessions(before?: number | null) {
    setLoadingSessions(true);
    try {
      const data = await api<{ sessions: Session[]; nextBefore: number | null }>("/sessions" + pageQuery(before));
      setSessions((current) => {
        if (before) {
          const known = new Set(current.map((item) => item.sessionId));
          return [...current, ...data.sessions.filter((item) => !known.has(item.sessionId))];
        }
        const known = new Set(data.sessions.map((item) => item.sessionId));
        return [...data.sessions, ...current.filter((item) => !known.has(item.sessionId))];
      });
      setSessionsBefore(data.nextBefore);
      setSessionsFailed(false);
    } catch {
      setSessionsFailed(true);
    } finally {
      setLoadingSessions(false);
    }
  }

  async function loadTurns(id: string, before?: number | null) {
    historyLoad.current?.abort();
    const controller = new AbortController();
    historyLoad.current = controller;
    setLoadingTurns(true);
    setHistoryFailed(false);
    try {
      const page = await api<{ turns: Turn[]; nextBefore: number | null }>(
        `/sessions/${encodeURIComponent(id)}/turns${pageQuery(before)}`, { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      const restored = page.turns.flatMap(turnMessages);
      setMessages((current) => before ? [...restored, ...current] : restored);
      setTurnsBefore(page.nextBefore);
      const recovered = retry && page.turns.some((turn) => turn.requestId === retry.requestId) ? retry : undefined;
      if (recovered) {
        setRetry((current) => current?.requestId === recovered.requestId ? undefined : current);
        setDraft((current) => current === recovered.body.message ? "" : current);
        const recoveredImages = new Set(recovered.images.map(({ id }) => id));
        setImages((current) => current.filter(({ id }) => !recoveredImages.has(id)));
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setHistoryFailed(true);
        setError((failure as Error).message);
      }
    } finally {
      if (historyLoad.current === controller) {
        historyLoad.current = null;
        setLoadingTurns(false);
      }
    }
  }

  useEffect(() => {
    void loadSessions();
    if (initialSession) void loadTurns(initialSession.sessionId);
    if (profileEntry && profileEntry !== "new") {
      void api<ProfileDetail>(`/api/profiles/${encodeURIComponent(profileEntry)}`).then(
        (page) => {
          if (page.sample) return;
          setDraft((current) => current || (
            `请修改展示页 ${page.id} 的第 ${page.revision} 版。保留我没有要求调整的资料。\n` +
            `当前草稿：${JSON.stringify(page.draft)}\n\n修改要求：`
          ));
        },
        (error: Error) => setError(error.message),
      );
    }
    void api<{ modelMode: string }>("/health").then(
      ({ modelMode }) => setHealth(modelMode === "deepseek" ? "deepseek" : "mock"),
      () => setHealth("offline"),
    );
    void api<typeof suggestions>("/suggestions.json").then(setSuggestions, () => {});
  }, []);

  useEffect(() => {
    persist();
  }, [retry, session]);

  function select(id?: string) {
    if (active.current || uploading || id === sessionId && id !== undefined) return;
    historyLoad.current?.abort();
    if (!id) {
      setLoadingTurns(false);
      if (retry && !retry.body.sessionId) setRetry(undefined);
    }
    setSessionId(id);
    setMessages([]);
    setTurnsBefore(null);
    setHistoryFailed(false);
    setError("");
    const remembered = retry && retry.body.sessionId === id && id ? retry : undefined;
    setDraft(remembered?.body.message ?? "");
    setImages(remembered?.images ?? []);
    setCompress(remembered?.body.compress ?? false);
    if (id) void loadTurns(id);
  }

  function streamEvent(event: ChatEvent) {
    setPending((current) => {
      if (!current) return current;
      switch (event.type) {
        case "step_start":
          return { ...current, label: `正在生成 · 第 ${event.step} 轮`, text: current.text && current.text + "\n\n" };
        case "text_delta":
          return { ...current, text: current.text + event.text };
        case "tool_start":
          return { ...current, label: `正在调用 ${event.name}` };
        default:
          return current;
      }
    });
  }

  function applyCard(card: Card) {
    setMessages((current) => current.map((message) => message.result?.interactions?.some(({ id }) => id === card.id)
      ? {
          ...message, result: {
            ...message.result,
            interactions: message.result.interactions.map((item) => item.id === card.id ? card : item),
          },
        }
      : message));
  }

  function promote(next: Session) {
    setSessionId(next.sessionId);
    setSessions((current) => [next, ...current.filter((item) => item.sessionId !== next.sessionId)]);
  }

  async function send(text = draft, retrying?: Retry) {
    if (active.current || uploading || loadingTurns) return;
    const body: ChatRequest = retrying?.body ?? {
      sessionId, message: text.trim(), compress, images: images.map(({ id }) => id),
    };
    const sentImages = retrying?.images ?? images;
    if (!body.message && !sentImages.length) return;
    const sameRequest = retry?.body.sessionId === body.sessionId && retry?.body.message === body.message &&
      !!retry.body.compress === !!body.compress && retry.body.preset === body.preset &&
      JSON.stringify(retry.body.images ?? []) === JSON.stringify(body.images ?? []);
    const request = retrying ?? { body, images: sentImages, requestId: sameRequest ? retry!.requestId : crypto.randomUUID() };
    const controller = new AbortController();
    active.current = controller;
    const user: Message = { id: request.requestId, role: "user", text: body.message, images: sentImages };
    setPending({ user, text: "", label: "正在调用模型…" });
    setRetry(request);
    persist(request);
    if (!retrying || draft === body.message) setDraft("");
    const sentIds = new Set(sentImages.map(({ id }) => id));
    setImages((current) => current.filter(({ id }) => !sentIds.has(id)));
    setError("");
    try {
      const result = await streamChat("/chat", { ...body, requestId: request.requestId }, controller.signal, streamEvent);
      const title = [...(body.message || "请查看这些图片")].slice(0, 25).join("").trim();
      const next = sessions.find((item) => item.sessionId === result.sessionId) ?? { sessionId: result.sessionId, title };
      promote(next);
      setMessages((current) => [...current, user, assistantMessage("reply-" + user.id, result)]);
      setRetry(undefined);
      setCompress(false);
      if (sameRequest || retrying) await loadTurns(result.sessionId);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "request_conflict") setRetry(undefined);
      setError(controller.signal.aborted ? "已停止，仍可重试这条消息。" : (failure as Error).message);
      setDraft((current) => current || body.message);
      setImages((current) => current.length ? current : sentImages);
      setCompress(!!body.compress);
    } finally {
      active.current = null;
      setPending(undefined);
    }
  }

  async function submitForm(card: Card, values: FormValues, requestId: string) {
    if (active.current || uploading || loadingTurns || !sessionId) return;
    const controller = new AbortController();
    active.current = controller;
    const user: Message = {
      id: requestId, role: "user", text: formSummary(card.fields ?? [], values),
    };
    setPending({ user, text: "", label: "正在提交表单…" });
    setError("");
    try {
      const result = await streamChat(
        `/interactions/${encodeURIComponent(card.id)}/reply`,
        { sessionId, values, requestId }, controller.signal, streamEvent,
      );
      applyCard({ ...card, values, status: "completed" });
      delete formDrafts.current[card.id];
      persist();
      setMessages((current) => [...current, user, assistantMessage("reply-" + user.id, result)]);
      if (session) promote(session);
    } finally {
      active.current = null;
      setPending(undefined);
    }
  }

  async function upload(files: File[]) {
    if (!files.length || active.current || uploading || loadingTurns) return;
    if (files.length + images.length > 4) return setError("每条消息最多上传 4 张图片。");
    setUploading(true);
    setError("");
    try {
      for (const file of files) {
        if (file.size > 2 * 1024 * 1024) throw new Error("单张图片的上限为 2 MB。");
        const image = await api<Image>("/images", {
          method: "POST", headers: { "content-type": file.type, "x-file-name": encodeURIComponent(file.name) }, body: file,
        });
        setImages((current) => [...current, image]);
      }
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setUploading(false);
    }
  }

  async function rename(title: string) {
    if (!sessionId) return;
    const next = await api<Session>(`/sessions/${encodeURIComponent(sessionId)}/title`, jsonRequest("PATCH", { title }));
    setSessions((current) => current.map((item) => item.sessionId === sessionId ? next : item));
  }

  return {
    session, sessionId, sessions, messages, draft, images, compress, error, pending, uploading, health, suggestions,
    loadingSessions, sessionsFailed, loadingTurns, historyFailed, sessionsBefore, turnsBefore,
    retry: retry && retry.body.sessionId === sessionId ? retry : undefined,
    setDraft, setCompress, select, loadSessions, loadTurns, send, upload, submitForm, applyCard, rename,
    abort: () => active.current?.abort(),
    removeImage: (id: string) => setImages((current) => current.filter((image) => image.id !== id)),
    formDraft: (id: string) => formDrafts.current[id],
    saveFormDraft(id: string, values: FormValues) {
      formDrafts.current[id] = values;
      persist();
    },
  };
}
