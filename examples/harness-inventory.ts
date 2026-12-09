import { createChatWorkflow, scopeInstructions } from "../src/chat-workflow.ts";
import { SUMMARY_SYSTEM_PROMPT } from "../src/compression.ts";
import type { ApplicationConfig, RuntimeConfig } from "../src/config/index.ts";
import { attachmentLabel } from "../src/images.ts";
import type { Interactions } from "../src/interactions.ts";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { createToolSet } from "../src/tool-executor.ts";
import type { TurnPhase } from "../src/turn.ts";
import type { Tool } from "../src/types.ts";

type Prompt = {
  id: string;
  title: string;
  group: string;
  role: "system" | "user";
  source: string;
  condition: string;
  text: string;
};
type ToolVariant = {
  definition: Pick<Tool, "description" | "parameters">;
  control?: Tool["control"];
  loading: "initial" | "on-demand";
  scenes: string[];
};
type ToolEntry = {
  id: string;
  group: string;
  variants: ToolVariant[];
};

export function buildHarnessInventory(
  app: ApplicationConfig,
  runtime: RuntimeConfig,
  version: string,
  baseTools: Tool[],
  interactions: Interactions,
  commonTools: Tool[] = [],
) {
  const store = new SqliteStore();
  try {
    const tasks = new TaskManager(undefined, app.presets, {
      switching: app.taskSwitching.enabled,
      configVersion: version,
      subject: app.subject,
    }, store);
    const prepare = createChatWorkflow(baseTools, tasks, interactions, app, commonTools);
    const prompts: Prompt[] = [
      {
        id: "application.role", title: "助手角色", group: "对话入口", role: "system",
        source: "应用配置 · role", condition: "每轮组装系统提示词时使用。", text: app.role,
      },
    ];
    if (app.scope) prompts.push({
      id: "application.scope", title: "助手工作范围", group: "对话入口", role: "system",
      source: "应用配置 · scope", condition: "配置允许话题和域外回复时追加。",
      text: scopeInstructions(app.scope),
    });
    const tools = new Map<string, ToolEntry>();
    const baseNames = new Set(baseTools.map(({ name }) => name));
    const commonNames = new Set(commonTools.map(({ name }) => name));
    const routingNames = new Set(tasks.routingTools("preview").map(({ name }) => name));
    const interactionNames = new Set(interactions.tools("preview", tasks, () => {}).map(({ name }) => name));
    const onDemand = app.loadToolsOnDemand ?? false;
    function addScene(id: string, title: string, phase: TurnPhase, condition: string) {
      prompts.push({
        id, title, group: "完整系统提示词", role: "system",
        source: "createChatWorkflow", condition, text: phase.systemPrompt,
      });
      const initial = createToolSet(phase.tools, onDemand).step().tools;
      const initialNames = new Set(initial.map(({ name }) => name));
      const candidates = onDemand ? [...initial, ...phase.tools] : initial;
      for (const { name, description, parameters, control } of candidates) {
        let entry = tools.get(name);
        if (!entry) {
          const group = name === "select_tools" && onDemand ? "工具加载"
            : commonNames.has(name) ? "公共工具"
            : baseNames.has(name) ? "应用工具"
            : routingNames.has(name) ? "任务路由"
            : interactionNames.has(name) ? "用户交互" : "任务工具";
          entry = { id: name, group, variants: [] };
          tools.set(name, entry);
        }
        const definition = { description, parameters };
        const loading = initialNames.has(name) ? "initial" : "on-demand";
        const existing = entry.variants.find((variant) =>
          variant.loading === loading && variant.control === control &&
          JSON.stringify(variant.definition) === JSON.stringify(definition));
        if (existing) existing.scenes.push(title);
        else entry.variants.push({ definition, control, loading, scenes: [title] });
      }
    }
    addScene("workflow.chat", "普通对话", prepare("preview", { message: "" }).phase, "本轮没有活动任务。");
    for (const preset of app.presets) {
      const prepared = prepare(`preview:${preset.id}`, { message: "", preset: preset.id });
      addScene(`workflow.task.${preset.id}`, `${preset.title} · ${preset.id}`, prepared.phase,
        "示例会话已进入该任务，草稿尚未填写。");
      if (routingNames.size) {
        addScene(`workflow.handoff.${preset.id}`, `${preset.title} · ${preset.id} · 切换后`,
          prepared.onHandoff(), "同一回合切换到该任务后继续处理当前消息。");
      }
    }

    const rules = interactions.instructions();
    if (rules) prompts.push({
      id: "interaction.rules", title: "交互规则", group: "用户交互", role: "system",
      source: "Interactions.instructions", condition: "运行配置允许交互卡时追加。", text: rules,
    });
    prompts.push(
      {
        id: "context.summary", title: "历史压缩", group: "上下文压缩", role: "system",
        source: app.summaryPrompt ? "应用配置 · summaryPrompt" : "compactContext · 默认提示词",
        condition: "模型压缩历史时使用，调用时附加本次输出预算。",
        text: app.summaryPrompt ?? SUMMARY_SYSTEM_PROMPT,
      },
      {
        id: "input.attachments", title: "附件引用", group: "对话入口", role: "user",
        source: "createChatWorkflow", condition: "消息含图片时追加引用前缀和附件名称、引用 ID。",
        text: attachmentLabel.trimStart(),
      },
    );
    for (const preset of app.presets) prompts.push({
      id: `preset.${preset.id}`, title: preset.title, group: "任务预设", role: "system",
      source: "应用配置 · presets.instructions", condition: "该预设成为活动任务时注入。",
      text: preset.instructions,
    });
    return {
      application: app.id, version, maxModelSteps: runtime.maxModelSteps,
      stopOnAwaitingUser: runtime.interaction.stopOnAwaitingUser,
      prompts, tools: [...tools.values()],
    };
  } finally {
    store.db.close();
  }
}

export type HarnessInventory = ReturnType<typeof buildHarnessInventory>;
