import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import {
  ArrowLeft, ArrowUp, ArrowUpRight, BookOpen, Braces, ChevronDown, CircleAlert, FileText, History, LoaderCircle,
  MessageCircle, PanelLeftOpen, Paperclip, Plus, Settings2, Square, X,
} from "lucide-react";
import type { CompressionInfo } from "../../../src/compression.ts";
import { api, type Message } from "./api";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "./components/ui/sheet";
import { Switch } from "./components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import { Textarea } from "./components/ui/textarea";
import { Interaction } from "./interaction";
import { HarnessPage } from "./harness";
import { useChat } from "./use-chat";
import { cn } from "./utils";

type Chat = ReturnType<typeof useChat>;
type WorkspaceNavigation = {
  href: string;
  inventory: boolean;
  onLink: (event: MouseEvent<HTMLAnchorElement>) => void;
};

export function BrandMark({ className }: { className?: string }) {
  return <span className={cn("brand-mark", className)} aria-hidden="true">
    <span /><span /><span /><span />
  </span>;
}

function SessionList({ chat, onSelect, navigation }: {
  chat: Chat; onSelect: (id?: string) => void; navigation: WorkspaceNavigation;
}) {
  return (
    <div className="sidebar-body">
      <a className="brand" href={navigation.inventory ? navigation.href : "/"}
        onClick={navigation.inventory ? navigation.onLink : undefined}><BrandMark /><span>Harness</span></a>
      <Button className="new-session" variant="outline" disabled={!!chat.pending || chat.uploading} onClick={() => onSelect()}>
        <Plus />新对话
      </Button>
      <div className="history-label"><History />会话历史</div>
      <nav className="history-list" aria-label="会话历史">
        {chat.sessions.map((item) => (
          <Button key={item.sessionId} variant="ghost" size="sm"
            className={cn("history-item", !navigation.inventory && item.sessionId === chat.sessionId && "history-active")}
            disabled={(!!chat.pending || chat.uploading) && (!navigation.inventory || item.sessionId !== chat.sessionId)}
            aria-current={!navigation.inventory && item.sessionId === chat.sessionId ? "page" : undefined}
            onClick={() => onSelect(item.sessionId)}>
            <MessageCircle strokeWidth={1.8} /><span>{item.title}</span>
          </Button>
        ))}
        {chat.loadingSessions && <p className="history-status"><LoaderCircle className="animate-spin" />正在读取会话</p>}
        {!chat.loadingSessions && !chat.sessions.length && !chat.sessionsFailed &&
          <p className="history-status">还没有会话</p>}
        {!chat.loadingSessions && (chat.sessionsBefore || chat.sessionsFailed) && <Button
          variant="ghost" size="sm" className="history-item" disabled={!!chat.pending}
          onClick={() => void chat.loadSessions(chat.sessionsBefore)}>
          <ChevronDown />{chat.sessionsFailed ? "重新读取" : "更多会话"}
        </Button>}
      </nav>
      <div className="sidebar-footer">
        <Button variant="ghost" size="sm" className="history-item" asChild><a href="/profiles" target="_blank" rel="noopener"><FileText />个人展示页</a></Button>
        <Button variant="ghost" size="sm" className={cn("history-item", navigation.inventory && "history-active")} asChild>
          <a href={navigation.href} onClick={navigation.onLink}>
            {navigation.inventory ? <><ArrowLeft />返回对话</> : <><Braces />提示词与工具</>}
          </a>
        </Button>
        <Button variant="ghost" size="sm" className="history-item" asChild><a href="/settings" target="_blank" rel="noopener"><Settings2 />助手工作范围</a></Button>
      </div>
    </div>
  );
}

function RenderMessage({ message, chat }: { message: Message; chat: Chat }) {
  const assistant = message.role === "assistant";
  const result = message.result;
  const profilePreview = result?.toolCalls.some(({ name, ok }) => name === "submit_profile" && ok)
    ? message.text.match(/\/profiles\/[a-zA-Z0-9-]{1,36}\?preview=1(?![a-zA-Z0-9&])/u)?.[0]
    : undefined;
  return (
    <article className={cn("message", assistant ? "assistant-message" : "user-message")}>
      {assistant && <BrandMark className="message-mark" />}
      <div className="message-body">
        {assistant && <h2 className="message-author">Harness</h2>}
        {message.text && <div className="message-copy">{message.text}</div>}
        {profilePreview && <Button asChild variant="outline" size="sm" className="mt-3">
          <a href={profilePreview} target="_blank" rel="noopener">预览展示页<ArrowUpRight /></a>
        </Button>}
        {!!message.images?.length && <div className="message-images">
          {message.images.map((file) => <img key={file.id} loading="lazy" src={file.path} alt={file.name} />)}
        </div>}
        {result?.interactions?.map((card) => (
          <Interaction key={card.id} card={card} sessionId={chat.sessionId} busy={!!chat.pending || chat.uploading || chat.loadingTurns}
            initialValues={chat.formDraft(card.id)}
            saveDraft={(values) => chat.saveFormDraft(card.id, values)}
            send={(text) => void chat.send(text)}
            submit={(values, id) => chat.submitForm(card, values, id)} update={chat.applyCard} />
        ))}
        {result && <Collapsible className="message-trace">
          <CollapsibleTrigger asChild>
            <Button size="xs" variant="ghost"><Braces />{result.modelCalls} 次模型调用 · {result.toolCalls.length} 次工具调用
              {result.compression.status === "compressed" && " · 已压缩"} <ChevronDown /></Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-2">
            <CompressionDetails metrics={result.compression} />
            {!!result.toolCalls.length && <pre className="data-block">{JSON.stringify(result.toolCalls, null, 2)}</pre>}
          </CollapsibleContent>
        </Collapsible>}
      </div>
    </article>
  );
}

function CompressionDetails({ metrics }: { metrics: CompressionInfo }) {
  const percent = (ratio: number) => `${(ratio * 100).toFixed(2)}%`;
  const count = (value: number) => value.toLocaleString();
  const switched = ["task_switched", "context_handoff"].includes(metrics.reason);
  const statusByReason: Record<string, string> = {
    below_threshold: "未触发压缩",
    disabled: "压缩已关闭",
    not_enough_turns: "暂无可压缩的旧回合",
    not_smaller: "摘要没有缩小输入，保留原历史",
    summary_failed: "摘要失败，保留原历史",
  };
  const status = switched ? "任务切换后重新组装上下文"
    : metrics.status === "compressed" ? (metrics.targetReached ? "已压缩 · 达到目标" : "已压缩 · 高于目标")
    : statusByReason[metrics.reason] ?? "本轮未压缩";
  return <section className="space-y-2 rounded-lg border p-3" aria-label="上下文与压缩">
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <strong>上下文使用量</strong><span className="text-xs text-muted-foreground">{status}</span>
    </div>
    <progress className="context-meter" value={Math.min(1, metrics.afterRatio)} max={1} aria-label="上下文使用量" />
    <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
      <div><dt className="text-muted-foreground">处理前</dt><dd>{count(metrics.beforeInputTokens)} tokens · {percent(metrics.beforeRatio)}</dd></div>
      <div><dt className="text-muted-foreground">{switched ? "切换后" : "处理后"}</dt>
        <dd>{count(metrics.afterInputTokens)} tokens · {percent(metrics.afterRatio)}</dd></div>
      <div><dt className="text-muted-foreground">压缩目标</dt>
        <dd>≤ {count(metrics.targetTokens)} tokens · {percent(metrics.targetTokens / metrics.inputBudgetTokens)}</dd></div>
      <div><dt className="text-muted-foreground">触发阈值</dt>
        <dd>{count(metrics.triggerTokens)} / {count(metrics.inputBudgetTokens)} tokens</dd></div>
    </dl>
    {metrics.status === "compressed" && <p className="text-xs text-muted-foreground">
      归纳 {metrics.summarizedTurns} 轮，保留 {metrics.keptTurns} 轮
      {metrics.summaryTokens !== undefined && metrics.summaryBudgetTokens !== undefined &&
        ` · 摘要 ${count(metrics.summaryTokens)} / ${count(metrics.summaryBudgetTokens)} tokens`}
    </p>}
    <p className="text-xs text-muted-foreground">Token 用量为估算值。</p>
  </section>;
}

type Tool = { name: string; description: string; parameters: unknown };

function Inspector({ chat, metrics, navigation }: { chat: Chat; metrics?: CompressionInfo; navigation: WorkspaceNavigation }) {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState<Tool[]>();
  const [toolError, setToolError] = useState("");
  const [title, setTitle] = useState("");
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setTools(undefined);
    setToolError("");
    const query = chat.sessionId ? "?sessionId=" + encodeURIComponent(chat.sessionId) : "";
    void api<Tool[]>("/tools" + query).then(
      (tools) => { if (current) setTools(tools); },
      (error: Error) => { if (current) setToolError(error.message); },
    );
    return () => { current = false; };
  }, [open, chat.sessionId]);

  return (
    <Dialog open={open} onOpenChange={(value) => {
      setOpen(value);
      if (value) { setTitle(chat.session?.title ?? ""); setFeedback(""); }
    }}>
      <DialogTrigger asChild><Button variant="outline" size="sm" className="inspector-trigger shadow-none" aria-label="工具与上下文"><Braces /><span>工具与上下文</span></Button></DialogTrigger>
      <DialogContent className="max-h-[min(85dvh,640px)] overflow-auto rounded-2xl sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>工具与上下文</DialogTitle>
          <DialogDescription>查看当前会话的运行信息。</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="session" className="gap-4">
          <TabsList><TabsTrigger value="session">会话</TabsTrigger><TabsTrigger value="tools">已注册工具</TabsTrigger></TabsList>
          <TabsContent value="session" className="space-y-4">
            <p className="break-all text-xs text-muted-foreground">{chat.sessionId ?? "发送消息后创建会话。"}</p>
            {chat.sessionId && <form className="space-y-2" onSubmit={async (event) => {
              event.preventDefault();
              setSaving(true);
              try { await chat.rename(title.trim()); setFeedback("标题已保存"); }
              catch (error) { setFeedback((error as Error).message); }
              finally { setSaving(false); }
            }}>
              <label htmlFor="session-title" className="text-sm font-medium">会话标题</label>
              <div className="flex items-center gap-2">
                <Input id="session-title" value={title} required maxLength={100} onChange={(event) => setTitle(event.target.value)} />
                <Button type="submit" disabled={saving || !title.trim()}>保存</Button>
              </div>
              {feedback && <p role="status" className="text-sm">{feedback}</p>}
            </form>}
            {metrics && <CompressionDetails metrics={metrics} />}
          </TabsContent>
          <TabsContent value="tools" className="space-y-2">
            {toolError ? <p role="alert" className="text-destructive">{toolError}</p> :
              !tools ? <p role="status">正在读取工具…</p> :
              !tools.length ? <p className="text-sm text-muted-foreground">当前会话没有注册工具。</p> :
              tools.map((tool) => <Collapsible key={tool.name} className="rounded-lg border p-3">
                <CollapsibleTrigger asChild><Button variant="ghost" size="sm" className="w-full justify-between"><code>{tool.name}</code><ChevronDown /></Button></CollapsibleTrigger>
                <CollapsibleContent><p className="my-2 text-sm text-muted-foreground">{tool.description}</p><pre className="data-block">{JSON.stringify(tool.parameters, null, 2)}</pre></CollapsibleContent>
              </Collapsible>)}
          </TabsContent>
        </Tabs>
        <Button asChild variant="outline" size="sm" className="justify-self-start">
          <a href={navigation.href} onClick={(event) => {
            navigation.onLink(event);
            if (event.defaultPrevented) setOpen(false);
          }}>查看提示词与工具详情<Braces /></a>
        </Button>
      </DialogContent>
    </Dialog>
  );
}

export function ChatPage({ profileEntry }: { profileEntry?: string }) {
  const chat = useChat(profileEntry);
  const [inventory, setInventory] = useState(() => location.pathname === "/harness");
  const [inventoryHref, setInventoryHref] = useState(() => inventory ? location.pathname + location.search : undefined);
  const [chatHref, setChatHref] = useState(() => inventory ? "/" : location.pathname + location.search);
  const [mobileOpen, setMobileOpen] = useState(false);
  const pageTitle = useRef<HTMLHeadingElement>(null);
  const focusTitle = useRef(false);
  const viewport = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const busy = !!chat.pending || chat.uploading || chat.loadingTurns;
  const empty = !chat.sessionId && !chat.messages.length && !chat.pending && !chat.loadingTurns;
  const info = chat.messages.findLast((message) => message.result)?.result?.compression;
  const healthText = { loading: "正在连接", offline: "连接失败", deepseek: "DeepSeek", mock: "Mock 模式" }[chat.health];

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || inventory) return;
    if (anchor.current) {
      node.scrollTop = anchor.current.top + node.scrollHeight - anchor.current.height;
      if (!chat.loadingTurns) anchor.current = null;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
  }, [chat.messages, chat.pending, chat.loadingTurns, inventory]);

  useEffect(() => {
    document.title = `${inventory ? "提示词与工具" : chat.session?.title ?? "对话"} · Harness`;
  }, [inventory, chat.session?.title]);

  useEffect(() => {
    if (!focusTitle.current) return;
    focusTitle.current = false;
    pageTitle.current?.focus();
  }, [inventory]);

  function syncLocation() {
    const href = location.pathname + location.search;
    const nextInventory = location.pathname === "/harness";
    if (nextInventory) {
      setInventoryHref(href);
    } else {
      setChatHref(href);
    }
    setInventory(nextInventory);
    setMobileOpen(false);
  }

  useEffect(() => {
    window.addEventListener("popstate", syncLocation);
    return () => window.removeEventListener("popstate", syncLocation);
  }, []);

  function navigate(href: string, replace = false) {
    if (href === location.pathname + location.search) return;
    focusTitle.current = inventory !== (new URL(href, location.origin).pathname === "/harness");
    if (replace) history.replaceState(null, "", href);
    else history.pushState(null, "", href);
    syncLocation();
  }

  const navigation: WorkspaceNavigation = {
    href: inventory ? chatHref : inventoryHref ?? "/harness",
    inventory,
    onLink(event) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(event.currentTarget.pathname + event.currentTarget.search);
    },
  };

  function select(id?: string) {
    if (id !== chat.sessionId || id === undefined) {
      follow.current = true;
      anchor.current = null;
      chat.select(id);
    }
    if (inventory) navigate(chatHref);
    setMobileOpen(false);
  }

  function send(text?: string, retrying?: Chat["retry"]) {
    follow.current = true;
    void chat.send(text, retrying).finally(() => composerInput.current?.focus());
  }

  return (
    <div className="workspace">
      <aside className="sidebar-desktop"><SessionList chat={chat} onSelect={select} navigation={navigation} /></aside>
      <main className="chat-main">
        <header className="app-header">
          <div className="header-start">
            <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
              <SheetTrigger asChild><Button variant="ghost" size="icon-sm" className="mobile-menu" aria-label="打开会话列表"><PanelLeftOpen /></Button></SheetTrigger>
              <SheetContent side="left" className="mobile-drawer">
                <SheetTitle className="sr-only">会话列表</SheetTitle>
                <SheetDescription className="sr-only">切换会话或新建对话。</SheetDescription>
                <SessionList chat={chat} onSelect={select} navigation={navigation} />
              </SheetContent>
            </Sheet>
            <h1 ref={pageTitle} tabIndex={-1}>{inventory ? "提示词与工具" : chat.session?.title ?? "新对话"}</h1>
          </div>
          <div className="header-end">
            {inventory ? <Button asChild variant="outline" size="sm" className="shadow-none">
              <a href={navigation.href} onClick={navigation.onLink}><ArrowLeft />返回对话</a>
            </Button> : <>
              <Badge variant="outline" className="connection"><span className={cn("connection-dot", chat.health)} />{healthText}</Badge>
              <Inspector chat={chat} metrics={info} navigation={navigation} />
              <Button asChild variant="outline" size="icon-sm" className="mobile-inventory-link shadow-none">
                <a href={navigation.href} onClick={navigation.onLink} aria-label="打开提示词与工具"><BookOpen /></a>
              </Button>
            </>}
          </div>
        </header>

        {inventoryHref && <HarnessPage href={inventoryHref} visible={inventory} onNavigate={(href) => navigate(href, true)} />}
        <div hidden={inventory} className={cn("chat-flow", empty && "chat-empty")}>
          <div ref={viewport} className="conversation" aria-label="对话内容" onScroll={(event) => {
            if (inventory) return;
            const node = event.currentTarget;
            follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 80;
          }}>
            {empty ? (
              <div className="welcome">
                <BrandMark className="welcome-mark" />
                <h2>有什么可以帮你？</h2>
                <p>发送消息或添加图片，开始一段对话。</p>
                {!!chat.suggestions.length && <div className="suggestions">
                  {chat.suggestions.map(({ label, prompt }, index) => <Button key={index} variant="outline" size="sm" onClick={() => send(prompt)}><FileText />{label}</Button>)}
                </div>}
              </div>
            ) : <div className="conversation-inner" aria-live="polite">
              {chat.turnsBefore && <Button variant="outline" size="sm" className="mx-auto flex" disabled={busy} onClick={() => {
                const node = viewport.current;
                if (node) anchor.current = { height: node.scrollHeight, top: node.scrollTop };
                void chat.loadTurns(chat.sessionId!, chat.turnsBefore);
              }}><History />更早的消息</Button>}
              {chat.loadingTurns && <p role="status" className="history-status justify-center"><LoaderCircle className="animate-spin" />正在读取消息…</p>}
              {chat.historyFailed && !chat.loadingTurns && chat.sessionId && <Button
                variant="outline" size="sm" className="mx-auto flex" onClick={() => void chat.loadTurns(chat.sessionId!)}>
                <History />重新读取消息
              </Button>}
              {chat.messages.map((message) => <RenderMessage key={message.id} message={message} chat={chat} />)}
              {chat.pending && <>
                {!chat.messages.some((message) => message.id === chat.pending!.user.id) &&
                  <RenderMessage message={chat.pending.user} chat={chat} />}
                <article className="message assistant-message">
                  <BrandMark className="message-mark" />
                  <div className="message-body">
                    <div className="pending-label" role="status"><LoaderCircle className="animate-spin" />{chat.pending.label}</div>
                    {chat.pending.text && <div className="message-copy">{chat.pending.text}</div>}
                  </div>
                </article>
              </>}
            </div>}
          </div>

          <section className="composer-area" aria-label="发送消息">
            <div className="composer-inner">
              {(chat.error || chat.retry && !chat.pending) && <div className="error-bar">
                {chat.error && <p role="alert"><CircleAlert />{chat.error}</p>}
                {chat.retry && !chat.pending && <Button size="sm" variant="outline" disabled={busy} onClick={() => send(undefined, chat.retry)}>重试发送</Button>}
              </div>}
              <form className="composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
                {!!chat.images.length && <div className="attachments">
                  {chat.images.map((image) => <div className="attachment" key={image.id}>
                    <img src={image.path} alt={image.name} />
                    <Button type="button" size="icon-xs" variant="secondary" aria-label={`移除 ${image.name}`} onClick={() => chat.removeImage(image.id)}><X /></Button>
                  </div>)}
                </div>}
                <Textarea ref={composerInput} aria-label="输入消息" aria-describedby="composer-hint"
                  placeholder="发送消息…" value={chat.draft} rows={2} maxLength={8000}
                  onChange={(event) => chat.setDraft(event.target.value)}
                  onPaste={(event) => {
                    const files = Array.from(event.clipboardData.files);
                    if (files.length) { event.preventDefault(); void chat.upload(files); }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      send();
                    }
                  }} />
                <div className="composer-toolbar">
                  <input ref={filePicker} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" hidden multiple onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    void chat.upload(files);
                  }} />
                  <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label="添加图片" onClick={() => filePicker.current?.click()}>
                    {chat.uploading ? <LoaderCircle className="animate-spin" /> : <Paperclip />}<span>图片</span>
                  </Button>
                  <label className="compress-label">
                    <Switch checked={chat.compress} onCheckedChange={chat.setCompress} disabled={busy} size="sm" />压缩上下文
                  </label>
                  <p id="composer-hint" className="composer-hint">Enter 发送<span>·</span>Shift + Enter 换行</p>
                  {chat.pending ? <Button type="button" aria-label="停止生成" size="icon-sm" className="rounded-full" onClick={chat.abort}><Square className="size-3 fill-current" /></Button> :
                    <Button type="submit" aria-label="发送消息" size="icon-sm" className="rounded-full"
                      disabled={busy || (!chat.draft.trim() && !chat.images.length)}><ArrowUp /></Button>}
                </div>
              </form>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
