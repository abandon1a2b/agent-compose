import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Eye, LoaderCircle, Plus } from "lucide-react";
import type { ProfileDetail, ProfileEntry } from "../../profiles/content.ts";
import { api, jsonRequest } from "./api";
import { BrandMark } from "./chat";
import { Button } from "./components/ui/button";
import { ProfilePreview } from "./profile-preview";
import { cn } from "./utils";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "./components/ui/dialog";

const statusLabel: Record<ProfileEntry["status"], string> = {
  draft: "草稿",
  published: "已发布",
  updated: "有未发布修改",
};

function ProfileShell({ children, listing = false }: { children: ReactNode; listing?: boolean }) {
  return (
    <div className="settings-page">
      <header className={cn("settings-header", !listing && "profile-shell-header")}>
        <a className="brand" href="/"><BrandMark /><span>Harness</span></a>
        <Button asChild variant="ghost" size="sm">
          <a href={listing ? "/" : "/profiles"}><ArrowLeft />{listing ? "返回对话" : "返回列表"}</a>
        </Button>
      </header>
      <main className={cn("settings-content", !listing && "profile-shell-content")}>{children}</main>
    </div>
  );
}

function Initial({ error = "" }: { error?: string }) {
  return error
    ? <p role="alert" className="mt-6 rounded-lg border p-4 text-sm text-destructive">{error}</p>
    : <p role="status" className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" />正在读取展示页…
      </p>;
}

function Status({ entry }: { entry: ProfileEntry }) {
  return <span className="profile-status" data-state={entry.sample ? "sample" : entry.status}>
    {entry.sample ? "固定样板" : statusLabel[entry.status]}
  </span>;
}

export function ProfileListPage() {
  const [entries, setEntries] = useState<ProfileEntry[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    document.title = "展示页 · Harness";
    const controller = new AbortController();
    void api<{ profiles: ProfileEntry[] }>("/api/profiles", { signal: controller.signal })
      .then(({ profiles }) => setEntries(profiles), (error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      });
    return () => controller.abort();
  }, []);

  return (
    <ProfileShell listing>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="tracking-tight text-3xl font-semibold sm:text-4xl">个人展示页</h1>
        <Button asChild><a href="/?profile=new"><Plus />在对话中创建</a></Button>
      </div>
      {!entries ? <Initial error={error} /> : (
        <ul aria-label="展示页列表" className="mt-7 divide-y border-y">
          {entries.map((entry) => (
            <li key={entry.id}>
              <a href={`/profiles/${encodeURIComponent(entry.id)}`} className="group flex items-center gap-3 py-5 focus-visible:outline-offset-2 sm:gap-4">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium transition-colors group-hover:text-primary">{entry.name}</p>
                  {entry.headline && <p className="mt-0.5 truncate text-sm text-muted-foreground">{entry.headline}</p>}
                  {entry.updatedAt && <time dateTime={entry.updatedAt} className="mt-0.5 block text-xs text-muted-foreground">
                    {new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(entry.updatedAt))}
                  </time>}
                </div>
                <Status entry={entry} />
                <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </ProfileShell>
  );
}

export function ProfileDetailPage({ id }: { id: string }) {
  const [page, setPage] = useState<ProfileDetail>();
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(new URLSearchParams(location.search).get("preview") === "1");
  const [confirmation, setConfirmation] = useState<number>();
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState("");
  const [notice, setNotice] = useState("");
  const path = `/profiles/${encodeURIComponent(id)}`;
  const showDraft = !!page && !page.sample && (preview || !page.published);
  const content = page && (showDraft ? page.draft : page.published ?? page.draft);

  useEffect(() => {
    const controller = new AbortController();
    void api<ProfileDetail>(`/api${path}`, { signal: controller.signal }).then(
      (data) => setPage(data),
      (error: Error) => { if (!controller.signal.aborted) setError(error.message); },
    );
    return () => controller.abort();
  }, [path]);

  useEffect(() => {
    document.title = content ? `${content.name} · 展示页` : "展示页 · Harness";
  }, [content?.name]);

  async function publish(revision: number) {
    setPublishing(true);
    setPublishError("");
    try {
      const published = await api<ProfileDetail>(`/api${path}/publish`, jsonRequest("POST", { revision }));
      setPage(published);
      setPreview(false);
      history.replaceState(null, "", path);
      setConfirmation(undefined);
      setNotice(`第 ${revision} 版已发布。`);
    } catch (error) {
      setPublishError((error as Error).message);
    } finally {
      setPublishing(false);
    }
  }

  return (
    <ProfileShell>
      {!page || !content ? <Initial error={error} /> : <>
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Status entry={page} />
            {showDraft && <span className="text-sm text-muted-foreground">预览第 {page.revision} 版</span>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {page.sample ? <Button asChild variant="outline" size="sm"><a href="/?profile=new"><Plus />创建自己的展示页</a></Button> : <>
              <Button asChild variant="outline" size="sm"><a href={`/?profile=${encodeURIComponent(page.id)}`}>在对话中修改</a></Button>
              {showDraft && page.published && <Button variant="ghost" size="sm" asChild><a href={path}>查看已发布版</a></Button>}
              {!showDraft && page.status === "updated" && <Button size="sm" asChild><a href={path + "?preview=1"}><Eye />预览新草稿</a></Button>}
              {showDraft && page.publishedRevision !== page.revision && <Button size="sm" onClick={() => {
                setPublishError("");
                setConfirmation(page.revision);
              }}>发布此版本</Button>}
            </>}
          </div>
        </div>
        {notice && <p role="status" className="mb-4 rounded-md border bg-accent px-3 py-2 text-sm text-primary">{notice}</p>}
        <ProfilePreview profile={content} />
        <Dialog open={confirmation !== undefined} onOpenChange={(open) => {
          if (!open && !publishing) setConfirmation(undefined);
        }}>
          <DialogContent showCloseButton={!publishing}>
            <DialogHeader>
              <DialogTitle>发布第 {confirmation} 版？</DialogTitle>
              <DialogDescription>确认后，这一版将成为展示页的已发布内容。</DialogDescription>
            </DialogHeader>
            {publishError && <p role="alert" className="text-sm text-destructive">{publishError}</p>}
            <DialogFooter>
              <Button variant="outline" disabled={publishing} onClick={() => setConfirmation(undefined)}>取消</Button>
              {publishError ? <Button variant="outline" asChild><a href={path + "?preview=1"}>重新读取草稿</a></Button> :
                <Button disabled={publishing || confirmation === undefined} onClick={() => {
                  if (confirmation !== undefined) void publish(confirmation);
                }}>{publishing ? "正在发布…" : "确认发布"}</Button>}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>}
    </ProfileShell>
  );
}
