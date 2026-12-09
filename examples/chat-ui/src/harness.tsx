import { useEffect, useState } from "react";
import { ArrowLeft, Braces, Check, ChevronDown, ChevronRight, Copy, FileText, LoaderCircle, Search } from "lucide-react";
import type { HarnessInventory } from "../../harness-inventory.ts";
import { api } from "./api";
import { BrandMark } from "./chat";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import "./harness.css";

type View = "prompts" | "tools";
type Prompt = HarnessInventory["prompts"][number];
type Tool = HarnessInventory["tools"][number];

function CodeBlock({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  return <div className="inventory-code">
    <div className="inventory-code-bar">
      <span>{label}</span>
      <Button size="sm" variant="ghost" onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus("已复制");
        } catch {
          setStatus("复制失败");
        }
      }}>
        {status === "已复制" ? <Check /> : <Copy />}
        <span aria-live="polite">{status || "复制"}</span>
      </Button>
    </div>
    <pre><code>{value}</code></pre>
  </div>;
}

function Metadata({ rows }: { rows: [string, string][] }) {
  return <dl className="inventory-meta">{rows.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>,
  )}</dl>;
}

function PromptDetail({ prompt }: { prompt: Prompt }) {
  return <article>
    <div className="inventory-detail-heading">
      <h2>{prompt.title}</h2>
      <code>{prompt.id}</code>
    </div>
    <CodeBlock value={prompt.text} label={`提示词原文 · ${prompt.role}`} />
    <Metadata rows={[
      ["来源", prompt.source],
      ["触发条件", prompt.condition],
    ]} />
  </article>;
}

type Parameter = {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: { enum?: unknown[] };
};

function Parameters({ schema }: { schema: Record<string, unknown> }) {
  const properties = Object.entries((schema.properties ?? {}) as Record<string, Parameter>);
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (!properties.length) {
    const emptyOnly = schema.type === "object" && schema.additionalProperties === false;
    return <p className="inventory-note">{emptyOnly ? "调用时传入空对象 {}。" : "查看完整 Schema 了解参数约束。"}</p>;
  }
  return <div className="inventory-table-wrap"><table>
    <thead><tr><th scope="col">参数</th><th scope="col">类型</th><th scope="col">必填</th><th scope="col">说明</th></tr></thead>
    <tbody>{properties.map(([name, spec]) => {
      const choices = spec?.enum ?? spec?.items?.enum;
      const type = Array.isArray(spec?.type) ? spec.type.join(" / ") : spec?.type;
      const notes = [spec?.description, choices?.map((value) => JSON.stringify(value)).join("、")].filter(Boolean);
      return <tr key={name}>
        <th scope="row"><code>{name}</code></th>
        <td>{type ?? "见 Schema"}</td>
        <td>{required.includes(name) ? "是" : "否"}</td>
        <td>{notes.join(" · ") || "—"}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function ToolDetail({ tool, stopOnAwaitingUser }: { tool: Tool; stopOnAwaitingUser: boolean }) {
  const [index, setIndex] = useState(0);
  const { definition, control, loading, scenes } = tool.variants[index];
  const behavior = control === "handoff" ? "切换任务并重建上下文"
    : control === "await_user" && stopOnAwaitingUser ? "等待用户操作" : "继续当前回合";
  return <article>
    <div className="inventory-detail-heading">
      <h2 className="inventory-tool-name">{tool.id}</h2>
      <span>{tool.group}</span>
    </div>
    <p className="inventory-description">{definition.description}</p>
    {tool.variants.length > 1 && <label className="inventory-variant">
      <span>场景版本</span>
      <select value={index} onChange={(event) => setIndex(Number(event.target.value))}>
        {tool.variants.map((variant, i) => <option value={i} key={i}>{variant.scenes[0]}</option>)}
      </select>
    </label>}
    <Metadata rows={[
      ["适用场景", scenes.join("、")],
      ["开放方式", loading === "initial" ? "场景首个模型步骤即可调用" : "经 select_tools 选中后开放"],
      ["执行成功后", behavior],
    ]} />
    <section className="inventory-section">
      <h3>输入参数</h3>
      <Parameters schema={definition.parameters} />
      <details className="inventory-schema" open>
        <summary><ChevronDown aria-hidden="true" />完整参数 Schema</summary>
        <CodeBlock key={index} value={JSON.stringify(definition.parameters, null, 2)} label="JSON" />
      </details>
    </section>
  </article>;
}

export function HarnessPage() {
  const [inventory, setInventory] = useState<HarnessInventory>();
  const [error, setError] = useState("");
  const [view, setView] = useState<View>(() => new URLSearchParams(location.search).get("view") === "tools" ? "tools" : "prompts");
  const [selectedId, setSelectedId] = useState(() => new URLSearchParams(location.search).get("item"));
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const entries = inventory?.[view] ?? [];
  const groups = [...new Set(entries.map((entry) => entry.group))];
  const term = query.trim().toLocaleLowerCase();
  const filtered = entries.filter((entry) => {
    if (group && entry.group !== group) return false;
    const keyword = "title" in entry ? `${entry.title} ${entry.source}`
      : entry.variants.map(({ definition }) => definition.description).join(" ");
    return `${entry.id} ${entry.group} ${keyword}`.toLocaleLowerCase().includes(term);
  });
  const selected = filtered.find(({ id }) => id === selectedId) ?? filtered[0];
  const unit = view === "tools" ? "个工具" : "段提示词";

  useEffect(() => {
    document.title = "提示词与工具 · Harness";
    const controller = new AbortController();
    void api<HarnessInventory>("/harness/inventory.json", { signal: controller.signal }).then(
      setInventory, () => { if (!controller.signal.aborted) setError("清单读取失败，请刷新重试。"); },
    );
    return () => controller.abort();
  }, []);

  function updateUrl(nextView: View, id?: string) {
    const url = new URL(location.href);
    if (nextView === "tools") url.searchParams.set("view", nextView);
    else url.searchParams.delete("view");
    if (id) url.searchParams.set("item", id);
    else url.searchParams.delete("item");
    history.replaceState(null, "", url);
  }

  return <main className="inventory-page">
    <Tabs className="gap-0" value={view} onValueChange={(value) => {
      const nextView = value as View;
      setView(nextView);
      setSelectedId(null);
      setQuery("");
      setGroup("");
      updateUrl(nextView);
    }}>
      <header className="inventory-top">
        <div className="inventory-toolbar">
          <div className="inventory-title"><BrandMark /><h1>提示词与工具</h1></div>
          <TabsList aria-label="清单类型" className="inventory-tabs">
            <TabsTrigger value="prompts" disabled={!inventory}><FileText />提示词<span>{inventory?.prompts.length}</span></TabsTrigger>
            <TabsTrigger value="tools" disabled={!inventory}><Braces />工具<span>{inventory?.tools.length}</span></TabsTrigger>
          </TabsList>
          {inventory && <p className="inventory-config">
            <code title={`配置版本 ${inventory.version}`}>{inventory.application}</code> · 每轮最多 {inventory.maxModelSteps} 步
          </p>}
          <Button variant="ghost" size="sm" className="inventory-back" asChild><a href="/"><ArrowLeft />返回对话</a></Button>
        </div>
      </header>
      {error ? <p role="alert" className="inventory-status text-destructive">{error}</p> :
      !inventory ? <p role="status" className="inventory-status inventory-note flex items-center gap-2"><LoaderCircle className="size-4 animate-spin" />正在读取清单</p> :
      <TabsContent value={view} className="inventory-workspace">
        <aside className="inventory-directory" aria-label="目录">
          <div className="inventory-filters">
            <div className="inventory-search">
              <Search aria-hidden="true" />
              <Input type="search" value={query} aria-label={`搜索${view === "tools" ? "工具" : "提示词"}`}
                placeholder={view === "tools" ? "搜索工具名或描述" : "搜索标题或调用点"}
                onChange={(event) => setQuery(event.target.value)} />
            </div>
            {groups.length > 1 && <select value={group} aria-label="筛选分组" onChange={(event) => setGroup(event.target.value)}>
              <option value="">全部分组</option>
              {groups.map((name) => <option key={name}>{name}</option>)}
            </select>}
            <p role="status" className={term || group ? "inventory-count" : "sr-only"}>{filtered.length} {unit}</p>
          </div>
          <nav aria-label={view === "tools" ? "工具目录" : "提示词目录"}>
            {groups.map((name) => {
              const items = filtered.filter((entry) => entry.group === name);
              if (!items.length) return null;
              return <section key={name}>
                <h3>{name}</h3>
                {items.map((entry) => <button key={entry.id} type="button"
                  aria-current={entry.id === selected?.id ? "true" : undefined}
                  onClick={() => {
                    setSelectedId(entry.id);
                    updateUrl(view, entry.id);
                  }}>
                  <span>
                    {"title" in entry ? <><strong>{entry.title}</strong><code>{entry.id}</code></> : <code>{entry.id}</code>}
                  </span>
                  <ChevronRight aria-hidden="true" />
                </button>)}
              </section>;
            })}
          </nav>
        </aside>
        <section className="inventory-detail" aria-label="配置详情">
          {!selected ? <p className="inventory-note">{entries.length ? "没有匹配的条目。" : "当前配置无可用工具。"}</p>
            : "title" in selected ? <PromptDetail key={selected.id} prompt={selected} />
            : <ToolDetail key={selected.id} tool={selected} stopOnAwaitingUser={inventory.stopOnAwaitingUser} />}
        </section>
      </TabsContent>}
    </Tabs>
  </main>;
}
