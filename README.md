<p align="center"><img src=".github/assets/banner.svg" alt="AgentCompose — A small core. Composable capabilities." width="100%" /></p>

<p align="center">
  <a href="https://github.com/abandon1a2b/agent-compose/actions/workflows/ci.yml"><img src="https://github.com/abandon1a2b/agent-compose/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?style=flat-square" alt="Node.js 22.18+" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square" alt="Strict TypeScript" />
  <img src="https://img.shields.io/badge/status-experimental-8b6caf?style=flat-square" alt="Experimental" />
</p>

<p align="center"><strong>A lightweight TypeScript agent harness for tools, context, tasks, and human interaction.</strong><br/>Compose business capabilities around a small, explicit execution core.</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="docs/protocol.md">API & interaction protocol</a> · <a href="#architecture">Architecture</a></p>

---

## What it does

AgentCompose connects a model to registered tools, manages conversation context, and lets users participate through model-authored forms and confirmation cards. Business integrations stay outside the core.

The included reference app uses **DeepSeek** for general chat. The runtime accepts an injected `Model`, `Tool[]`, and `TaskExecutor`; the demo is one composition, not the framework's domain.

| Capability | Implementation |
| --- | --- |
| **Tool execution** | Registered tools, structured results, bounded loops and cancellation signals |
| **Streaming** | Incremental model text and tool progress over an HTTP event stream |
| **Context compaction** | Configurable input-budget ratios; preserves complete recent turns |
| **Tasks** | Versioned drafts, pause/switch/resume, executor bindings and configuration versions |
| **Human interaction** | Model-authored questions, forms and version-bound confirmations |
| **Images** | Local upload, previews and multimodal messages through the DeepSeek adapter |
| **Configuration** | Validated YAML application definitions and runtime policies |
| **Separation of concerns** | Core, integrations and reference clients have distinct directories |

> **Status:** an experimental, single-process implementation for local development. The local application persists sessions, turns and tasks in SQLite at `data/agent-compose.sqlite` (override with `SQLITE_PATH`). Uploaded images use process memory. The optional Meilisearch indexing adapter is disabled by default.

## Quick start

**Requirements:** Node.js **22.18+** and npm. Install dependencies with npm. Node runs TypeScript directly.

```bash
git clone https://github.com/abandon1a2b/agent-compose.git
cd agent-compose
npm ci
cp .env.example .env
```

Set your own `DEEPSEEK_API_KEY` in `.env`, then run:

```bash
npm run dev
```

Open **[http://127.0.0.1:4318](http://127.0.0.1:4318)**.

`npm run dev` watches the server and React / shadcn/ui client, which can be refreshed after a rebuild. `npm start` builds the client once and starts the server. Both serve the chat page and the Harness API on the same port.

For an **offline smoke check** without a model key:

```bash
MODEL_MODE=mock npm run dev
```

Mock mode supports basic text and history checks. It does not replace a real model's language understanding, vision or form generation.

### Try it

Send a message, then ask the assistant to recall your previous message. To try the `submit_profile` tool, open the [showcase list](http://127.0.0.1:4318/profiles) for the fixed sample or choose the sample-data suggestion in Mock mode. The tool saves a draft. Open the preview to confirm publication. The published page stays visible while new edits are in draft, and user-created pages are stored in local SQLite.

## Architecture

```mermaid
flowchart LR
    User[User] --> UI[Reference client]
    UI --> HTTP[HTTP adapter]
    HTTP --> Core[AgentCompose core]
    Core <--> Model[Model adapter]
    Core --> Tools[Registered tools]
    Core <--> Context[Context & compaction]
    Core <--> Tasks[Tasks & confirmations]
    Tools --> Integration[Business integration]
    Integration --> API[Your business API]
```

```text
src/                           Core execution, protocols and included infrastructure adapters
  loop.ts                      Model → tools → model
  chat.ts                      Conversation orchestration
  compression.ts               Context compaction
  interactions.ts              Questions, forms and confirmations
  tasks/                       Generic task state and execution contracts
  config/                      Configuration validation and versioning
configs/
  runtime.yaml                 Execution and context policies
  applications/chat.yaml       Default chat and history-summary prompts
examples/
  local-app.ts                 Composition root for npm start / npm run dev
  chat-ui/                     Reference browser client
test/                         Unit, protocol and integration tests
```

**Dependency direction:** examples compose integrations and core; integrations implement core interfaces. The core does not import business definitions or the standalone content service.

The included DeepSeek, HTTP and in-memory image implementations are infrastructure adapters within `src/`; this project does not yet split them into separately distributed packages.

## Configuration over business branches

[`configs/runtime.yaml`](configs/runtime.yaml) controls execution limits, timeouts, interaction types and compaction. Edit [chat.yaml](configs/applications/chat.yaml) to change the conversation prompt (`role`), summarization prompt (`summaryPrompt`), or welcome suggestions. Applications may optionally supply a topic scope and register task executors.

- `HARNESS_RUNTIME_CONFIG` and `HARNESS_APPLICATION_CONFIG` select alternate files.
- The local app overlays an optional, Git-ignored `configs/local.yaml` with top-level `runtime` and `application` sections. Nested mappings merge by key and lists replace the base list. Restart after edits.
- Secrets, model endpoint and deployment addresses stay in environment variables.
- Configurations are loaded as immutable startup snapshots and assigned a version hash.
- **Restart after editing YAML configuration.** Current tasks are not migrated across restarts.
- Topic restrictions are prompt-based, not a guaranteed semantic firewall.

## Model-authored interaction, trusted execution

The model can request a form using a constrained protocol:

```json
{
  "kind": "form",
  "title": "Describe the task",
  "fields": [
    { "id": "owner", "type": "text", "label": "Owner", "required": true },
    { "id": "hours", "type": "number", "label": "Estimated effort", "unit": "hours", "min": 0.01, "required": true }
  ],
  "submitLabel": "Continue"
}
```

The reference client renders allowed controls. The server validates replies against the stored definition and returns structured user input to the conversation.

**Submitting information is not authorization to execute.** Confirmation binds to the actual task revision and actor. Changing or switching a task invalidates earlier pending approval. Code-registered execution capabilities cannot be weakened by application configuration.

Generating a waiting interaction can end the current turn immediately, avoiding an extra model call just to announce that a card was created.

## Extend the runtime

```ts
import { createChatHandler, createHttpServer, type Model, type Tool } from './src/index.ts';

const tools: Tool[] = [{
  name: 'lookup_status',
  description: 'Read the current service status.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: async (_input, signal) => {
    signal.throwIfAborted();
    return { status: 'ready' };
  },
}];

// Supply an implementation of the Model interface.
export function serve(model: Model) {
  const chat = createChatHandler(model, tools);
  return createHttpServer(chat, 'custom').listen(4318, '127.0.0.1');
}
```

Importing `src/index.ts` does not start a server. Business operations implement [`TaskExecutor`](src/tasks/executor.ts), which returns a generic result with application-defined fields.

For a single turn with caller-managed storage, import [`runTurn`](src/turn.ts). Pass the model, loaded conversation, new user message, and a phase containing the system prompt and tools. It returns the updated model context, the complete turn transcript, and the runtime result for the caller to save.

## Development

```bash
npm run check
npm test
```

Tests use local fixtures and protocol stubs; they do not require a real model key. They cover tools, streaming, compaction, form replies, version-bound confirmation, configuration validation and task switching.

## Current boundaries

- **Uploaded images:** server restarts invalidate local image references.
- **Local-only reference server:** no production authentication or multi-tenant identity layer.
- **No distributed workers or durable recovery:** external side effects must implement their own idempotency.
- **Estimated token budgets:** compaction uses a heuristic, not an exact provider tokenizer.
- **Lossy summaries:** preserve recent turns and validate important information with users.
- **Image limits:** four images per message, 2 MB each; PNG/JPEG/WebP/GIF/AVIF, 64 MB process cache.
- **Cooperative cancellation:** custom tools must respect their `AbortSignal`.

These are explicit prototype boundaries, not production guarantees.
