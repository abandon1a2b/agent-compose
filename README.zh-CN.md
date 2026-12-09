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

`npm run dev` 会监听服务代码和 React / shadcn/ui 前端，前端重建后刷新页面即可。`npm start` 构建前端后启动服务，两者选一个运行。

不使用真实模型时可运行：

```bash
MODEL_MODE=mock npm run dev
```

默认示例支持通用对话，并注册 `submit_profile` 展示页工具。打开 [展示页列表](http://127.0.0.1:4318/profiles) 可以查看固定样板。用 Mock 模式点击聊天页的「用示例资料创建展示页」，即可离线走通提交草稿、预览和确认发布。

问「现在几点？」即可验证公共工具 `get_current_time`。它读取运行服务的系统时钟，以 ISO 8601 返回 UTC 时间，在普通对话和任务回合都可以使用。

展示页只要求姓名。简介、头像、地点、状态、技能、项目、经历和联系方式按实际资料展示，缺失的区块会自动隐藏。发布后的页面保留已发布内容，直到下一版确认发布。新建和修改的展示页保存在本地 SQLite。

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

通用的任务、表单、确认和工具执行接口保留在 `src/`，供其他应用按需组合。
应用可以通过 `loadToolsOnDemand: true` 让模型按需加载工具定义，也可以在创建 `Interactions` 时注册动态表单选项。
[查看配置和接口协议](docs/protocol.md)。

应用也可以直接调用 [runTurn](src/turn.ts)，传入模型、已加载的对话、当前用户消息、系统提示词和工具。它返回下一轮所需的上下文、本轮记录及运行结果，由调用方决定何时保存。`createChatHandler` 负责会话读取和请求幂等，并在同一次 SQLite 提交保存对话、任务草稿和交互卡。

需要确认的执行在 SQLite 中按草稿版本认领。执行器确定操作没有产生副作用时，可抛出 `TaskExecutionRejected`，由用户重新确认。同一执行器绑定改变了字段之外的执行协议时，可以更新 `TaskExecutor.protocolVersion` 来阻止旧草稿按新协议执行。

## 开发与测试

```bash
npm run check
npm test
```

测试使用本地桩和模拟执行器，不需要真实模型密钥。

## 当前限制

- 服务重启后，上传图片的本地引用失效。
- 验证服务仅监听本机，没有生产认证和租户隔离。
- 外部执行在中断后不会自动重发，结果待核对时需要查看下游。应用注册的工具自行管理外部副作用。
- token 计数是估算；历史摘要是有损归纳。
- 图片最多4张/消息、2MB/张，当前进程缓存上限64MB。
- 自定义工具必须配合 `AbortSignal` 才能及时取消。

当前内置模型适配为 DeepSeek；HTTP与内存图片实现仍在 `src/` 内，尚未全部拆成独立发布包。这里不宣称已经是生产级、完全供应商无关的平台。

### SQLite 存储

本地示例默认写入 `data/agent-compose.sqlite`，可用 `SQLITE_PATH` 指定路径。
一个 session 可以有多个 task，部分唯一索引保证至多一个当前任务。每个完成的 turn
与最新模型上下文在同一事务提交。任务草稿、执行状态和结果单独持久化。
服务重启后，客户端可用原 sessionId 继续对话，Web 页面也可以从服务端读取历史并修改会话标题。
聊天请求可以携带 requestId，重发相同请求时复用已完成的轮次。[查看接口协议](docs/protocol.md)。
上传图片的原始文件仍在进程内缓存。
同一数据库按单个应用服务进程部署。执行器调用途中进程退出时，需核对执行结果后再处理 executing 任务。

库调用方可以将 `new SqliteStore(path)` 作为第四个参数传给 `TaskManager`，
省略时使用内存数据库。Meilisearch 提供独立的 `indexSqlite(store, url, apiKey?)`
批量索引适配器，默认关闭，应用不会连接或写入搜索服务。
