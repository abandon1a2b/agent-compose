# API & interaction protocol

The reference app serves UI and API on `http://127.0.0.1:4318`. APIs are local-development interfaces without production authentication.

## Chat

```http
POST /chat
Content-Type: application/json
```

```json
{"message":"你好，请简短介绍一下你能做什么。","stream":true}
```

Optional fields: `sessionId` to continue a conversation, `images` containing uploaded image IDs, and `compress: true` to request a compaction attempt. Send the preset on the first turn; subsequent task changes can be handled by registered routing tools.

Clients can send a globally unique `requestId` (a UUID is suitable). Retry with the same ID and input, including whether `sessionId` was supplied on the first attempt. A completed request returns its saved result, including the original session ID, even after a restart. A streaming replay sends a single `done` event. The `stream` flag does not affect request identity.

Reusing an ID for different input returns `409 request_conflict`. If the original call is still running, retry after `409 session_busy`. A call that stopped before committing can run again with the same ID. This only deduplicates committed chat turns; tools with side effects need their own idempotency.

With `stream: true`, the response is newline-delimited JSON (`application/x-ndjson`):

```json
{"type":"step_start","step":1}
{"type":"text_delta","text":"你好，有什么可以帮你？"}
{"type":"tool_start","name":"render_interaction"}
{"type":"tool_end","name":"render_interaction","ok":true}
{"type":"done","result":{"sessionId":"...","reply":"...","interactions":[],"modelCalls":1,"toolCalls":[],"compression":{}}}
```

The last example abbreviates the result. The actual response includes full compaction metrics and can include `task` and `textParts`. Waiting interactions may end with an empty `reply`; clients must render `interactions` too.

Errors after streaming begins arrive as `{"type":"error","status":400,"message":"..."}`. Do not treat HTTP 200 alone as a successful completed turn. Without streaming, `/chat` returns a JSON result or a JSON error with the corresponding HTTP status.

### On-demand tool definitions

Set `loadToolsOnDemand: true` in application YAML to initially expose only the `select_tools` selector when tools are registered. Its description contains the available names and descriptions. The model calls it with `{"tools":["tool_name"]}`. Full parameter definitions are available in the next model step, and calls to unopened tools return an error. Selection counts toward the normal model-step and context budgets, and resets each turn and after a task handoff. Applications use eager tool definitions by default.

## Session history

| Endpoint | Result |
| --- | --- |
| `GET /sessions` | `{sessions, nextBefore}`. Most recently active first. Each entry includes `sessionId`, `title`, `turnCount` and `updatedAt`. |
| `GET /sessions/:id/turns` | `{turns, nextBefore}`. Retrieves the latest page by default and orders that page oldest first. Each turn includes `seq`, `createdAt`, `requestId`, `replyToCardId`, `user: {text, images}` and `result`. |
| `PATCH /sessions/:id/title` | Accepts `{"title":"新的标题"}` and returns `{sessionId, title}`. The default title comes from the first user message. |

For either list, pass the page's `nextBefore` as `before` to fetch older records. A null cursor marks the end. The optional `limit` ranges from 1 to 50 and defaults to 20. The history exposes completed turns and returns only image IDs and names for uploaded images.

## Interactions

The model calls `render_interaction` with one of:

- `question`: a title and up to four choices.
- `form`: a title and up to six typed fields for a generic form. For a task form, omit `fields` or pass `fieldIds`.
- `confirmation`: a title; the server binds the real task, actor and revision.

The renderer accepts a bounded component vocabulary, not executable HTML or arbitrary action URLs.

### Form replies

```http
POST /interactions/:id/reply
Content-Type: application/json
```

```json
{"sessionId":"...","requestId":"client-generated-id","values":{"owner":"小林","hours":2},"stream":true}
```

The server validates against its stored definition and continues the same conversation with a structured user message. Invalid fields return `fieldErrors`; invalid JSON or session references are rejected. Repeated submissions with the same normalized answer reuse the result. A stale task revision requires a new form.

### Dynamic form options

With `runtime.interaction.formsRequireTask: true`, forms require an active task and the server builds the fields from its missing required inputs assigned to the user. If that set exceeds `maxFormFields`, use text to ask for the details. Existing values and assistant-drafted fields stay out of task forms. A task text or textarea field can declare an `optionsKey` to render as a select with server-provided options.

A task form saves its validated values in the same SQLite transaction as the continuation. The model receives the new `draftVersion` and the `savedDraftPatch` already applied to the draft. The submitted values remain protected from changes by the model during that turn. Generic forms created with `fields` pass their values to the model for interpretation.

A `select` or `multiselect` field may use `optionsKey` in place of the static `options` array. The key must be registered on the same `Interactions` instance used by the chat handler and HTTP server.

```ts
const interactions = new Interactions(runtime.interaction, {
  available_modes: {
    description: "Available synchronization modes",
    load: ({ signal }) => {
      signal.throwIfAborted();
      return [{ value: "manual", label: "Manual" }];
    },
  },
});
```

`GET /interactions/:id/options?sessionId=...&fieldId=...` returns `{options: [{value, label}]}` for the persisted form field. The provider receives the session ID and an abort signal and may return up to 100 options with distinct string values. A multiselect accepts up to eight values per submission.

Clients display the labels and submit the values. The server checks new submissions against a fresh provider result and returns a field error if an option has changed. The Web client reloads the affected field's options. Provider failures return `503` and the request can be retried.

### Confirmation

```http
POST /interactions/:id/confirm
Content-Type: application/json
```

```json
{"sessionId":"..."}
```

The client cannot replace the bound revision or execution arguments. The task manager verifies the snapshot before executing. A form reply or a conversational “yes” does not bypass this confirmation gate.

## Images

Upload raw bytes to `POST /images`, with `Content-Type: image/png`, `image/jpeg`, `image/webp`, `image/gif` or `image/avif`. Optional `X-File-Name` is URL-encoded. The response supplies an ID and local preview path.

Pass IDs in `/chat`'s `images` array. The model adapter resolves them to multimodal content. `GET /images/:id` serves previews. Images are memory-only, not permanent business assets.

## Discovery and tasks

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Health and model mode |
| `GET /presets` | Configured application presets |
| `GET /tools?sessionId=...` | Available tools for the session |
| `GET /tasks/:id?sessionId=...` | Task snapshot |
| `POST /tasks/:id/draft` | `{sessionId, version, patch}` |
| `POST /tasks/:id/confirm` | `{sessionId, version}` |
| `POST /tasks/:id/cancel` | `{sessionId}` |

Task execution requirements come from registered code capabilities. Read-only tasks may execute without approval; tasks that require confirmation cannot be downgraded by application configuration.

These endpoints currently use session identifiers as local access references. Integrate a real identity and permission layer before exposing them beyond local development.
