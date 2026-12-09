import { createChatWorkflow, scopeInstructions } from "../src/chat-workflow.ts";
import { SUMMARY_SYSTEM_PROMPT } from "../src/compression.ts";
import type { ApplicationConfig, RuntimeConfig } from "../src/config/index.ts";
import { attachmentLabel } from "../src/images.ts";
import { INTERACTION_KINDS, interactionRules, interactionToolDefinition, type Interactions } from "../src/interactions.ts";
import { SqliteStore } from "../src/storage.ts";
import { TaskManager } from "../src/tasks/index.ts";
import { getTaskDefinition, resumeTaskDefinition, startTaskDefinition, updateDraftDefinition } from "../src/tasks/tool-definitions.ts";
import { createToolSet, toolSelectorDefinition } from "../src/tool-executor.ts";
import { tools as builtinTools } from "../src/tools/index.ts";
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
  enabled?: boolean;
};
type ToolVariant = {
  definition: Pick<Tool, "description" | "parameters">;
  control?: Tool["control"];
  loading: "initial" | "on-demand" | "reference";
  scenes: string[];
  enablement?: string;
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
    prompts.push({
      id: "application.scope", title: "助手工作范围", group: "对话入口", role: "system",
      source: "应用配置 · scope", condition: "配置允许话题和域外回复时追加。",
      text: scopeInstructions(app.scope ?? {
        mode: "prompt", allowedTopics: ["{allowedTopics}"], outOfScopeReply: "{outOfScopeReply}",
      }),
      enabled: !!app.scope,
    });
    const tools = new Map<string, ToolEntry>();
    const baseNames = new Set(baseTools.map(({ name }) => name));
    const commonNames = new Set(commonTools.map(({ name }) => name));
    const routingNames = new Set(tasks.routingTools("preview").map(({ name }) => name));
    const interactionReference = interactionToolDefinition({
      ...runtime.interaction, allowedKinds: [...INTERACTION_KINDS], formsRequireTask: false,
    });
    const availableKinds = new Set<string>();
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
        if (name === interactionReference.name) {
          const properties = parameters.properties as Partial<typeof interactionReference.parameters.properties> | undefined;
          for (const kind of properties?.kind?.enum ?? []) availableKinds.add(kind);
        }
        let entry = tools.get(name);
        if (!entry) {
          const group = name === "select_tools" && onDemand ? "工具加载"
            : commonNames.has(name) ? "公共工具"
            : baseNames.has(name) ? "应用工具"
            : routingNames.has(name) ? "任务路由"
            : name === interactionReference.name ? "用户交互" : "任务工具";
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
    const plainPhase = prepare("preview", { message: "" }).phase;
    addScene("workflow.chat", "普通对话", plainPhase, "本轮没有活动任务。");
    for (const preset of app.presets) {
      const prepared = prepare(`preview:${preset.id}`, { message: "", preset: preset.id });
      addScene(`workflow.task.${preset.id}`, `${preset.title} · ${preset.id}`, prepared.phase,
        "示例会话已进入该任务，草稿尚未填写。");
      if (routingNames.size) {
        addScene(`workflow.handoff.${preset.id}`, `${preset.title} · ${preset.id} · 切换后`,
          prepared.onHandoff(), "同一回合切换到该任务后继续处理当前消息。");
      }
    }

    if (availableKinds.size) prompts.push({
      id: "interaction.rules", title: "交互规则", group: "用户交互", role: "system",
      source: "interactionRules", condition: "在允许交互卡的场景中追加对应规则。",
      text: interactionRules({ ...runtime.interaction, allowedKinds: [...availableKinds] }),
    });
    const interactionTitles = { question: "补问卡规则", form: "表单规则", confirmation: "确认卡规则" };
    for (const kind of INTERACTION_KINDS) {
      const enabled = availableKinds.has(kind);
      if (enabled && kind !== "form") continue;
      prompts.push({
        id: `interaction.${kind}`, title: interactionTitles[kind], group: "用户交互", role: "system",
        source: "interactionRules",
        condition: kind === "form" && runtime.interaction.formsRequireTask
          ? "运行配置允许 form 且场景有活动任务时可用。"
          : `运行配置 interaction.allowedKinds 包含 ${kind} 时可用。`,
        text: interactionRules({ ...runtime.interaction, allowedKinds: [kind] }),
        enabled,
      });
    }

    function addReference(
      { name, description, parameters, control }: Omit<Tool, "execute">,
      group: string,
      enablement: string,
      includeAlongsideActive = false,
    ) {
      const definition = { description, parameters };
      const existing = tools.get(name);
      if (existing && (!includeAlongsideActive || existing.variants.some((variant) =>
        JSON.stringify(variant.definition) === JSON.stringify(definition)))) return;
      const variant: ToolVariant = { definition, control, loading: "reference", scenes: [], enablement };
      if (existing) existing.variants.push(variant);
      else tools.set(name, { id: name, group, variants: [variant] });
    }
    addReference(interactionReference, "用户交互",
      "交互类型由 interaction.allowedKinds 决定。任务表单使用 fieldIds，动态选项需要注册提供器。", true);
    addReference(toolSelectorDefinition(plainPhase.tools), "工具加载",
      "应用开启 loadToolsOnDemand 且当前场景有可选工具时使用。");
    const routingEnablement = "配置任务预设并开启 taskSwitching.enabled 后可用。";
    addReference(startTaskDefinition(app.presets.map(({ id }) => id)), "任务路由", routingEnablement);
    addReference(resumeTaskDefinition(), "任务路由", routingEnablement);
    addReference(getTaskDefinition(), "任务工具", "进入活动任务后可用。");
    addReference(updateDraftDefinition(), "任务工具", "进入活动任务后可用。");
    for (const tool of builtinTools)
      addReference(tool, "内置工具", "由应用注册后可用。");

    prompts.push(
      {
        id: "context.summary", title: "历史压缩", group: "上下文压缩", role: "system",
        source: app.summaryPrompt ? "应用配置 · summaryPrompt" : "compactContext · 默认提示词",
        condition: "模型压缩历史时使用，调用时附加本次输出预算。",
        text: app.summaryPrompt ?? SUMMARY_SYSTEM_PROMPT,
        enabled: runtime.compression.enabled,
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
