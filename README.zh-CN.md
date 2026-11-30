<p align="center"><img src=".github/assets/banner.svg" alt="AgentCompose" width="100%" /></p>

<p align="center"><strong>轻量的 TypeScript Agent Harness</strong><br/>把工具、上下文、任务和人机交互组合成业务 Agent。</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong> · <a href="docs/protocol.md">接口协议</a></p>

## 核心能力

| 能力 | 实现 |
| --- | --- |
| 工具循环 | 模型 → 注册工具 → 模型，具备轮数限制和取消信号 |
| 流式输出 | 增量文本、工具进度、完成与错误事件 |
| 上下文压缩 | 按模型输入预算占比触发，保留最近完整回合 |
| 任务管理 | 草稿版本、暂停/切换/恢复、确认与执行 |
| 模型生成交互 | 问题、表单、确认卡片；不执行模型生成的HTML |
| 图片输入 | 上传、预览、多模态消息 |
| 配置驱动 | 角色、业务范围、字段、执行器和运行策略由 YAML 定义 |
| 业务隔离 | 核心、业务适配器、验证页面分开维护 |

**当前定位是本地验证与开发原型。** 本地示例通过 SQLite 保存会话、轮次和任务；附件仍在内存中。

## 快速启动

需要 Node.js **22.18+** 和 npm。使用 npm 安装依赖，Node 直接运行 TypeScript。

```bash
git clone https://github.com/abandon1a2b/agent-compose.git
cd agent-compose
npm ci
cp .env.example .env
```

在 `.env` 填入自己的 `DEEPSEEK_API_KEY`，然后：

```bash
npm run dev
```

打开 [http://127.0.0.1:4318/](http://127.0.0.1:4318/)。页面和 API 共用端口。

`npm start` 为非监听模式，两者选一个启动。

不使用真实模型时可运行：

```bash
MODEL_MODE=mock npm run dev
```

默认启动通用对话，不注册工具、业务任务或交互卡片。可连续发送两条消息，验证上下文是否保留。Mock 模式用于离线检查文本与历史记录。

## 配置

- [chat.yaml](configs/applications/chat.yaml) 中的 `role` 是对话系统提示词，`summaryPrompt` 是历史压缩提示词，`suggestions` 控制首页快捷消息。
- [runtime.yaml](configs/runtime.yaml) 定义模型调用次数、超时、交互策略和压缩预算。
- 用 `HARNESS_APPLICATION_CONFIG` 和 `HARNESS_RUNTIME_CONFIG` 指定其他配置路径。服务启动时校验配置，修改 YAML 后重启生效。
- 模型密钥、地址、端口和 SQLite 路径通过环境变量设置。

本地启动会自动读取可选的 `configs/local.yaml`。该文件由 Git 忽略；团队共享默认值仍放在上面的两个 YAML 文件中。只填写需要覆盖的字段，对象按字段合并，列表整体替换。修改后重启服务。例如：

```yaml
application:
  role: 请用简洁的中文回答。
runtime:
  compression:
    keepRecentTurns: 6
```

开发模式会监听仓库内的配置和私有知识库。修改后等服务重新启动，再刷新页面。可在本地配置里设置 `application.knowledgeFile`，填写 `resource/tool/` 下的 YAML 文件名。文件内容是条目列表，每条包含 `topic`、`answer` 和 `source`。整个目录由 Git 忽略。

通用的任务、表单、确认和工具执行接口保留在 `src/`，供其他应用按需组合。

## 开发与测试

```bash
npm run check
npm test
```

测试使用本地桩和模拟执行器，不需要真实模型密钥。

## 当前限制

- 服务重启后，上传图片的本地引用失效。
- 验证服务仅监听本机，没有生产认证和租户隔离。
- 未实现分布式调度或持久任务恢复；外部写操作仍需下游幂等支持。
- token 计数是估算；历史摘要是有损归纳。
- 图片最多4张/消息、2MB/张，当前进程缓存上限64MB。
- 自定义工具必须配合 `AbortSignal` 才能及时取消。

当前内置模型适配为 DeepSeek；HTTP与内存图片实现仍在 `src/` 内，尚未全部拆成独立发布包。这里不宣称已经是生产级、完全供应商无关的平台。

### SQLite 存储

本地示例默认写入 `data/agent-compose.sqlite`，可用 `SQLITE_PATH` 指定路径。
一个 session 可以有多个 task，部分唯一索引保证至多一个当前任务。每个完成的 turn
与最新模型上下文在同一事务提交。任务草稿、执行状态和结果单独持久化。
服务重启后，客户端可用原 sessionId 继续对话。上传图片的原始文件仍在进程内缓存。
同一数据库按单个应用服务进程部署。执行器调用途中进程退出时，需核对执行结果后再处理 executing 任务。

库调用方可以将 `new SqliteStore(path)` 作为第四个参数传给 `TaskManager`，
省略时使用内存数据库。Meilisearch 提供独立的 `indexSqlite(store, url, apiKey?)`
批量索引适配器，默认关闭，应用不会连接或写入搜索服务。

### 多业务问答

根路径默认是简单对话。私有的 `configs/local.yaml` 可以声明多个独立入口。例如：

```yaml
businesses:
  forum:
    name: 论坛客服
    role: 先查询知识库，再回答论坛问题。
    knowledgeDir: forum
  helpdesk:
    name: 工单客服
    role: 根据知识库解释工单流程。
    knowledgeDir: helpdesk
```

从 `/b/forum` 或 `/b/helpdesk` 进入对应业务。业务可以直接引用本地仓库中的 Markdown。例如，在 `businesses.forum` 下填写：

```yaml
documents:
  root: /absolute/path/to/forum
  files:
    - README.md
    - docs/install.md
  aliases:
    "docs/install.md#快速开始": ["部署", "安装"]
```

`files` 是相对根目录的显式文件清单，章节别名可选。服务端在当前业务范围内自动检索，将最多三个片段随本轮问题送给模型。每个 Markdown 片段携带章节、相对路径、行号和内容版本。编辑或删除原文后，下一次检索更新对应索引；修改文件清单后重启。原始片段不会写入对话历史。旧的 `knowledgeDir` FAQ 仍可单独使用或与 Markdown 一起检索。

调用 `POST /chat` 时，新会话通过 `businessId` 选择业务；续聊只需 `sessionId`。若显式设置顶层 `defaultBusiness`，根页面跳转到该业务，新会话也会使用它。已建会话始终沿用 SQLite 中记录的业务，旧版会话保留通用归属。

### 飞书群内问答

在私有的 `configs/local.yaml` 中将应用机器人绑定到已声明的业务：

```yaml
application:
  feishu:
    businessId: gooseforum
    allowedGroupIds: []
    allowedUserIds: []
```

在项目根目录的 `.env` 设置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 并重启服务。
在飞书开放平台添加机器人能力，选择长连接接收事件，订阅 `im.message.receive_v1`，
授予接收群聊中 @ 机器人的消息及以应用身份发消息的权限，使配置在目标租户生效。
`GET /health` 的 `feishu` 字段显示连接状态。默认应用不启用飞书。

私聊问答仅向 allowedUserIds 中列出的本应用用户 open_id 开放，缺省或空列表时关闭。未授权用户发送文本时会收到本人 open_id 和 allowedUserIds 的添加说明；已授权用户直接发送文本即可；请启用接收单聊消息权限。群聊中，只有获准的群内明确 @ 本机器人的文本会触发问答。在未授权群直接 @ 机器人，授权状态回复会附上该群的 `chat_id`。可在本地配置中预先填写 allowedGroupIds，或在 .env 配置 FEISHU_APPROVER_OPEN_ID 并重启服务，启用管理员私聊审批。未授权群每条新的文本 @ 都会收到当前授权状态，已在群里的机器人同样适用。未知群首次 @ 时向指定管理员发送一条申请，包含业务和群 ID。管理员在同一租户私聊机器人，按通知回复「批准 申请码」或「拒绝 申请码」。决定保存在 SQLite；批准后从下一次 @ 开始回答。连接和入群保持静默。审批需开通接收单聊消息权限。私聊当前机器人发送 `/whoami` 可获取本人在此应用下的 open_id；将该值填写到 `.env` 的 `FEISHU_APPROVER_OPEN_ID` 后重启。此命令只返回身份，不授予权限。

群回复使用 JSON 2.0 卡片，需开通 cardkit:card:write。生成期间更新同一张卡片，最后展示完整回答。若创建卡片失败，该条消息改用文本回复；卡片已发送后，更新失败会重试同一卡片。单实例使用 SQLite 保存收件箱、群会话映射和待发送回复。
同一条入站消息按租户、应用与消息 ID 去重。网络失败会退避重试，同一次回复复用飞书发送幂等标识；
单阶段连续失败五次后停止自动重试，记录仍在 `feishu_messages`。
