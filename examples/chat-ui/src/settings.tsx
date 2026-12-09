import { useEffect, useState } from "react";
import { ArrowLeft, ChevronDown, LoaderCircle, MessagesSquare, NotebookPen } from "lucide-react";
import { api } from "./api";
import { BrandMark } from "./chat";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";

type Scope = {
  role: string;
  scope?: { allowedTopics: string[]; outOfScopeReply: string };
  taskSwitching: { enabled: boolean };
  presets: {
    title: string; instructions: string; confirmationRequired: boolean;
    fields: { label: string; draftBy?: string; required?: boolean }[];
  }[];
};

export function SettingsPage() {
  const [config, setConfig] = useState<Scope>();
  const [error, setError] = useState("");
  useEffect(() => {
    document.title = "助手工作范围 · Harness";
    void api<Scope>("/settings/scope.json", { cache: "no-store" }).then(setConfig, () => setError("配置读取失败，请刷新重试。"));
  }, []);

  return (
    <div className="settings-page">
      <header className="settings-header">
        <a className="brand" href="/"><BrandMark /><span>Harness</span></a>
        <Button asChild variant="outline" size="sm"><a href="/"><ArrowLeft />返回对话</a></Button>
      </header>
      <main className="settings-content">
        <h1>助手工作范围</h1>
        {error ? <p role="alert" className="mt-6 text-destructive">{error}</p> : !config ? (
          <p role="status" className="mt-6 flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />正在读取配置…</p>
        ) : (
          <>
            <Card className="mt-7 gap-3 py-5 shadow-none">
              <CardHeader className="px-5"><CardTitle className="text-base">助手角色</CardTitle></CardHeader>
              <CardContent className="whitespace-pre-wrap px-5 text-sm leading-7 text-muted-foreground">{config.role}</CardContent>
            </Card>
            <Tabs defaultValue="scope" className="mt-8 gap-4">
              <TabsList><TabsTrigger value="scope"><MessagesSquare />对话范围</TabsTrigger><TabsTrigger value="tasks"><NotebookPen />任务规则</TabsTrigger></TabsList>
              <TabsContent value="scope">
                {config.scope ? <div className="grid gap-4 sm:grid-cols-2">
                  <Card className="gap-3 py-5 shadow-none">
                    <CardHeader className="px-5"><CardTitle className="text-base">允许的话题</CardTitle></CardHeader>
                    <CardContent className="px-5"><ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground">
                      {config.scope.allowedTopics.map((topic) => <li key={topic}>{topic}</li>)}
                    </ul></CardContent>
                  </Card>
                  <Card className="gap-3 py-5 shadow-none">
                    <CardHeader className="px-5"><CardTitle className="text-base">超出范围时的回复</CardTitle></CardHeader>
                    <CardContent className="px-5"><blockquote className="text-sm leading-7 text-muted-foreground">{config.scope.outOfScopeReply}</blockquote></CardContent>
                  </Card>
                </div> : <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">通用对话，未限定话题。</p>}
              </TabsContent>
              <TabsContent value="tasks" className="space-y-4">
                <p className="text-sm text-muted-foreground">{config.taskSwitching.enabled ? "切换任务时，当前草稿会暂停。" : "当前配置已关闭任务切换。"}</p>
                {!config.presets.length && <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">当前未配置任务。</p>}
                {config.presets.map((preset, index) => (
                  <Collapsible key={index} className="rounded-xl border bg-card p-3">
                    <CollapsibleTrigger asChild><Button variant="ghost" className="w-full justify-between">{preset.title}<ChevronDown /></Button></CollapsibleTrigger>
                    <CollapsibleContent className="space-y-3 px-3 py-2">
                      <p className="whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{preset.instructions}</p>
                      <Badge variant="secondary">{preset.confirmationRequired ? "执行前需要确认" : "可直接执行"}</Badge>
                      <ul className="divide-y text-sm">
                        {preset.fields.map((field, fieldIndex) => <li className="flex flex-wrap justify-between gap-2 py-2" key={fieldIndex}>
                          {field.label}<span className="text-muted-foreground">{field.draftBy === "assistant" ? "AI 起草" : "用户提供"} · {field.required ? "执行时必填" : "选填"}</span>
                        </li>)}
                      </ul>
                    </CollapsibleContent>
                  </Collapsible>
                ))}
              </TabsContent>
            </Tabs>
          </>
        )}
      </main>
    </div>
  );
}
