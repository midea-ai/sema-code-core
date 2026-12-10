# 事件类型目录

本文档列出 Sema Core 中所有可监听事件的名称、数据结构和使用说明。

> **进程级事件**：`cron:update` 和 `mcp:server:status` 属于进程级事件，描述全局资源状态变化，与具体会话无关，应通过 `SemaCore.on` 订阅。进程级事件监听器生命周期跟随 Core 实例，`dispose()` 时自动摘除。其余事件均为会话级事件，通过 `SemaSession.on` 订阅。

## 会话生命周期

### `session:ready`

会话初始化完成，可以开始发送用户输入。

```typescript
{
  pid: number                      // Core 进程 ID
  workingDir?: string              // 工作目录路径；未显式配置 workingDir 时可能为空
  sessionId: string                // 会话唯一标识
  historyLoaded: boolean           // 是否加载了历史记录
  usage: {
    useTokens: number              // 当前会话已使用的 token 数
    maxTokens: number              // 模型最大 token 限制
    promptTokens: number           // 提示词使用的 token 数
    cacheReadTokens?: number       // 最近一次请求命中缓存的输入 token 数；服务商未返回时缺失
    cacheWriteTokens?: number      // 最近一次请求写入缓存的 token 数（仅 Anthropic 格式有）
  }
  projectInputHistory: string[]    // 项目历史输入记录
  todos: TodoItem[]                // 待办事项列表
  readFileTimestamps: Record<string, number>  // 文件读取时间戳
}
```

### `session:interrupted`

用户调用 `session.interrupt()` 中断了当前会话执行。开启 `enableInputRetract` 且命中输入撤销时不发本事件，改发 `input:retracted`。

```typescript
{
  agentId: string   // 被中断的代理 ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  content: string   // 中断原因描述，如 "Process cancelled by user"
}
```

### `session:error`

发生了无法恢复的错误。

```typescript
{
  type: 'api_error' | 'fatal_error' | 'context_length_exceeded' | 'model_error' | 'compact_error'
  error: {
    code: string
    message: string
    details?: { error?: string; reason?: string }  // 只有文本：原始错误文本 / 原因码
  }
}
```

流式请求超时以 `api_error` 发出：`STREAM_TIMEOUT`（整体超过 10 分钟）、`STREAM_IDLE_TIMEOUT`（收到首包后连续 3 分钟无新数据；首包前只受整体超时约束）。后台请求（如权限判定）超时只中止请求，不发此事件。

### `session:cleared`

会话已重置（消息历史清空）。

```typescript
{
  sessionId: string | null   // 被清空的会话 ID，null 表示当前会话
}
```

## 状态管理

### `state:update`

处理状态变化。

```typescript
{
  state: 'idle' | 'processing'
}
```

| 状态 | 含义 |
|------|------|
| `idle` | 空闲，等待用户输入 |
| `processing` | AI 处理中 |

## 用户输入

### `input:received`

`processUserInput` 收到用户输入时触发，无论是立即处理还是入队等待。

```typescript
{
  inputId: string          // 输入唯一标识，用于区分相同内容的不同输入
  input: string            // 处理后的输入内容
  originalInput?: string   // 原始输入内容
  queued: boolean          // 是否入队等待（true 表示当前正在处理中，输入已入队）
  queueLength: number      // 当前队列长度（入队后的长度）
  source?: 'user' | 'cron' | 'goal' // 输入来源，缺省 'user'；'cron' 为定时任务自动发送，'goal' 为长期目标自动续轮输入，UI 按用户输入渲染并加来源标签
  attachments?: InputImageAttachment[] // 仅 queued 时携带：原始图片附件，供排队气泡回显缩略图
  goal?: GoalInputMark     // 长期目标标记：/goal <文本>（set / update，按接收时状态判）与自动续轮（round）；以 input:processing 为准
}
```

### `input:processing`

真正开始处理用户输入时触发：新一轮由 `processQuery` 发出，运行中的轮内注入由注入路径发出。

```typescript
{
  inputId: string          // 输入唯一标识，与 input:received 中的 inputId 对应
  input: string            // 正在处理的输入内容
  originalInput?: string   // 原始输入内容
  attachments?: InputImageAttachment[] // 规范化后的图片附件（已过滤非法类型、已压缩），两条路径都回吐；每项带 path（原图落盘的绝对路径，落盘失败时缺省），宿主存档可只留 path、显示时按路径读原图
  source?: 'user' | 'cron' | 'goal' // 输入来源，含义同 input:received
  goal?: GoalInputMark     // 长期目标标记：set / update / round，UI 据此给气泡打标
  injected?: boolean       // 仅轮内注入时为 true：输入追加进当前轮的工具结果、不开新轮，在历史里不是独立消息，inputId 不能作为 fork / branch 锚点
}
```

`GoalInputMark` 为 `{ action: 'set' | 'update' | 'round'; round: number; maxRounds: number }`，同样挂在持久化的用户消息上，UI 不用解析输入文本即可打标。

### `input:retracted`

输入撤销：`enableInputRetract` 开启时，用户在模型产出正文前调用 `session.interrupt()`，本条输入当作没发生，历史里不留这条输入与中断提示。与 `session:interrupted` 互斥，一次中断只发其一。

```typescript
{
  inputId: string          // 被撤销输入的标识，与 input:received / input:processing 中的 inputId 对应
  input: string            // 提交时的完整输入内容
  originalInput?: string   // 提交时的原始输入内容
}
```

UI 收到后删除该 `inputId` 的输入气泡和本轮已展示的思考内容，把原文放回输入框。有排队输入时紧接着开始处理下一批，不会先转 idle，所以回填要在本事件到达时做。

撤销需同时满足：

- 中断来自 `session.interrupt()`（关闭会话等其他中断不算）
- 本批只有一条用户输入，非静默、不以 `/` 开头，且当前没有运行中的长期目标
- 这条输入处理期间用户没有再提交新输入（定时任务、后台任务通知等自动来源的入队不算）
- 是本轮第一次模型请求，且本轮没有触发自动压缩
- 模型尚未产出正文（只有思考内容或还没有任何输出）

不满足时走原有中断逻辑，发 `session:interrupted`。已写入上翻输入历史的记录、已执行的 UserPromptSubmit hook 不回滚。

## AI 消息

### `message:thinking:chunk`

AI 流式输出的思考内容片段（Extended Thinking 功能）。

```typescript
{
  id: string     // 消息唯一 ID，对应 Anthropic Message 的 id
  delta: string  // 本次新增的思考片段
}
```

### `message:text:chunk`

AI 流式输出的文本响应片段。

```typescript
{
  id: string     // 消息唯一 ID，对应 Anthropic Message 的 id
  delta: string  // 本次新增的文本片段
}
```

### `message:complete`

AI 完成本轮响应（可能还有后续工具调用）。

```typescript
{
  id: string              // 消息唯一 ID，对应 Anthropic Message 的 id
  agentId: string         // 发出响应的代理 ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  reasoning: string       // 完整思考内容（如果有）
  content: string         // 完整文本响应
  hasToolCalls: boolean   // 是否包含工具调用
  toolCalls?: Array<{
    name: string          // 工具名称
  }>
}
```

## 工具事件

### `tool:permission:request`

工具需要用户授权才能执行。必须在当前 `SemaSession` 上调用 `respondToToolPermission()` 回应，否则执行将一直等待。

```typescript
{
  agentId: string                          // 代理 ID
  toolId: string                           // 工具调用唯一 ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string                         // 工具名称
  title: string                            // 展示给用户的标题
  content: string | Record<string, any>    // 工具调用详情（可能含 diff 预览等）
  options: Record<string, string>          // 可选操作字典，key 为操作标识，value 为显示文本
}
```

**回应方法**：

```javascript
session.respondToToolPermission({
  toolId: data.toolId,
  toolName: data.toolName,
  selected: 'agree',   // 或 'allow' / 'refuse' / 其他自定义选项
})
```

### `tool:permission:response`

用户通过 `session.respondToToolPermission()` 发送的权限响应（内部事件）。

```typescript
{
  toolId: string    // 与请求中的 toolId 对应
  toolName: string
  selected: string  // 用户选择的操作标识
}
```

### `tool:permission:auto`

AutoRun 档位下，工具动作经快速模型判定为 `safe` 而**自动放行**时触发（不触发 `tool:permission:request`）。仅模型判断放行才发该事件，只读白名单、项目内文件编辑、Skill 等确定性放行不触发。**单向通知，无需回应。**

```typescript
{
  agentId: string    // 代理 ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  toolId: string     // 工具调用唯一 ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string   // 工具名称
  content: string    // 一句简短说明，如 "Allowed by model check · auto mode"
}
```

### `tool:execution:chunk`

工具执行期间，工具结果的中间态推送。结构与 `tool:execution:complete` 相同，`content` 仅包含本次新增的 delta。MCP 工具调用超过 3 秒未返回时也会发一次该事件作为运行中提示。

```typescript
{
  agentId: string
  toolId: string
  toolName: string
  title: string
  summary: string
  content: string | Record<string, any>   // 仅本次新增的内容
}
```

### `tool:execution:complete`

工具成功执行完毕。声明 `supportsInterrupt()` 的工具被用户中断时也走这个事件（而非 `tool:execution:error`），以 `interrupted` 标记区分。

```typescript
{
  agentId: string                        // 代理 ID
  toolId: string                         // 工具调用唯一 ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string                       // 工具名称
  title: string                          // 简短标题
  summary: string                        // 执行摘要
  content: string | Record<string, any>  // 工具返回的详细内容
  interrupted?: boolean                  // 工具在执行途中被用户中断、以部分或空结果正常结束（仅 supportsInterrupt 的工具）
}
```

### `tool:execution:error`

工具执行失败。

```typescript
{
  agentId: string
  toolId?: string                 // 工具调用唯一 ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string
  title: string
  content: string                 // 错误信息
  input?: Record<string, any>     // 工具调用参数
}
```

## Todos

### `todos:update`

任务列表发生变化（create_todo / update_todo 工具执行后触发）。

```typescript
TodoItem[]

interface TodoItem {
  id: string                               // 任务唯一标识
  title: string                            // 任务标题
  status: 'pending' | 'in_progress' | 'completed'
  progressText: string                     // in_progress 状态时展示的进行中描述
}
```

## 问答交互

### `pick:option:request`

AI 请求向用户展示表单（`ask_form` 工具调用）。必须在当前 `SemaSession` 上调用 `respondToPickOption()` 回应，否则执行将一直等待。

```typescript
{
  agentId: string                          // 代理 ID
  questions: Array<
    | { type: 'radio'; id: string; label: string; required?: boolean; options: string[] }
    | { type: 'checkbox'; id: string; label: string; required?: boolean; options: string[]; maxSelections?: number }
    | { type: 'select'; id: string; label: string; required?: boolean; options: string[] }
    | { type: 'text'; id: string; label: string; required?: boolean; placeholder?: string }
    | { type: 'textarea'; id: string; label: string; required?: boolean; placeholder?: string }
  >                                        // 1-7 个问题
  estimatedTime?: string                   // UI 展示的预计填写时间
  intro?: string                           // 表单引导语
}
```

**回应方法**：

```javascript
session.respondToPickOption({
  agentId: data.agentId,
  answers: '- Framework: React\n- Features: Auth; Billing',
})
```

### `pick:option:response`

用户通过 `session.respondToPickOption()` 发送的问答响应（内部事件）。

```typescript
{
  agentId: string
  answers: string | null   // 预格式化纯文本答案；null 表示用户取消整个表单
}
```

## Plan 模式

### `plan:exit:request`

AI 请求退出 Plan 模式（调用了 plan_to_agent 工具）。必须在当前 `SemaSession` 上调用 `respondToPlanExit()` 回应。

```typescript
{
  agentId: string
  planFilePath: string      // 计划文件相对路径
  planContent: string       // 计划文件内容
  options: {
    startEditing: string           // "开始代码编辑"
    clearContextAndStart: string   // "清理上下文，并开始代码编辑"
  }
}
```

**回应方法**：

```javascript
session.respondToPlanExit({
  agentId: data.agentId,
  selected: 'startEditing',  // 或 'clearContextAndStart'
})
```

### `plan:exit:response`

用户通过 `session.respondToPlanExit()` 发送的 Plan 退出响应（内部事件）。

```typescript
{
  agentId: string
  selected: 'startEditing' | 'clearContextAndStart'
}
```

### `plan:implement`

Plan 模式退出，已清空上下文，准备开始实施。仅当用户选择 `clearContextAndStart` 时触发。

```typescript
{
  planFilePath: string   // 计划文件相对路径
  planContent: string    // 计划文件 .md 的内容
}
```

## SubAgent

### `task:agent:start`

SubAgent 开始执行。

```typescript
{
  taskId: string         // 子代理任务唯一标识
  agent_type: string     // 代理类型
  title: string          // 任务标题
  instructions: string   // 任务指令
  background: boolean    // 是否后台运行
}
```

### `task:agent:end`

SubAgent 执行结束。

```typescript
{
  taskId: string                                      // 子代理任务唯一标识
  status: 'completed' | 'failed' | 'interrupted'      // 执行状态
  content: string   // 结果描述，如 'Interrupted' 或 'Done(12 tools use · 12.1k tokens · 2m 14s)'
}
```

## 后台任务

### `task:start`

后台任务启动（`run_shell` 后台命令、转入后台的 `SubAgent` 或空闲超时转后台的 `MCPTool`）。

```typescript
{
  taskId: string
  pid?: number
  command: string
  filepath: string
  status: 'running' | 'completed' | 'failed' | 'killed'
  type: 'RunShell' | 'SubAgent' | 'MCPTool'
  agentType?: string   // SubAgent 任务专用：代理类型（对应 agent_type）
  progress?: string    // MCPTool 任务专用：转后台前已收到的最新进度文案
}
```

### `task:end`

后台任务结束。

```typescript
{
  taskId: string
  status: 'completed' | 'failed' | 'killed'
  summary: string
}
```

### `task:transfer`

前台 Agent 通过 `transferToBackground()` 转为后台运行时触发。数据格式与 `task:start` 一致，便于 UI 层统一处理。

```typescript
{
  taskId: string
  pid?: number
  command: string
  filepath: string
  status: 'running' | 'completed' | 'failed' | 'killed'
  type: 'RunShell' | 'SubAgent' | 'MCPTool'
  agentType?: string   // SubAgent 任务专用：代理类型（对应 agent_type）
  progress?: string    // MCPTool 任务专用：最新进度文案
}
```

### `task:progress`

后台 MCP 任务收到 `notifications/progress` 时触发（覆盖式语义，后一条替换前一条；不累加、不写入最终结果）。

```typescript
{
  taskId: string
  progress: string     // 最新一条进度文案
  current?: number     // 可选：原始 progress 数值
  total?: number       // 可选：原始 total 数值
}
```

## 权限档位

### `permissionLevel:update`

会话权限自由度档位变更。

```typescript
{
  level: 'Ask' | 'AutoEdit' | 'AutoRun' | 'Bypass'   // 当前权限档位
}
```

## 会话模型

### `model:update`

本会话生效的主模型发生变化时触发：`session.switchModel()` 切到不同模型，或被本会话钉住的模型被 `delModel` 删除后回退全局。切到已生效的模型不触发。

```typescript
{
  modelName: string                          // 本会话生效的主模型 profile 名
  modelList: string[]                        // 全局模型列表
  taskConfig: { main: string; quick: string } // main 为本会话生效值，quick 沿用全局
}
```

## 定时任务

### `cron:update`

定时任务列表发生变化时触发，UI 层收到后应重新加载任务列表。

```typescript
{}   // 无数据负载
```

> 进程级事件，通过 `SemaCore.on` 订阅。

## 旁路问答

### `quickchat:response`

用户通过 `/quickchat` 命令发起的旁路问题响应，不影响主对话状态。

```typescript
{
  question: string   // 用户问题
  content: string    // 回答内容
}
```

## 其他事件

### `hook:notice`

hook 的提示通道：`systemMessage` 展示、超时/配置告警、输入被 `UserPromptSubmit` hook 拦截的提示。内容展示给用户，不进模型上下文。

```typescript
{
  kind: 'systemMessage' | 'warning' | 'blocked'
  hookEvent?: string          // 关联的 hook 事件名（SessionStart / PreToolUse / …）
  message: string             // 展示文本
  command?: string            // 关联的 hook 命令
  source?: 'user' | 'project' | 'plugin'
  pluginName?: string         // 仅 source 为 'plugin'：所属插件名
}
```

### `file:reference`

解析到用户输入中的 `@文件引用`。

只有成功解析并生成补充信息的引用会进入该事件。图片会以图片内容块注入；PDF 由 `view_file` 处理，未指定范围时小 PDF 会读取，大 PDF 会提示使用分页参数；压缩包、可执行文件等不支持内联读取的二进制文件会被跳过。

```typescript
{
  references: Array<{
    type: 'file' | 'dir'
    name: string
    content: string
  }>
}
```

### `conversation:usage`

每轮对话完成后的 Token 使用统计。

```typescript
{
  usage: {
    useTokens: number          // 当前会话已使用的 token 数
    maxTokens: number          // 模型最大 token 限制
    promptTokens: number       // 提示词使用的 token 数
    cacheReadTokens?: number   // 最近一次请求命中缓存的输入 token 数；服务商未返回时缺失，命中率可按 cacheReadTokens / promptTokens 计算
    cacheWriteTokens?: number  // 最近一次请求写入缓存的 token 数（仅 Anthropic 格式有）
  }
}
```

### `compact:exec`

上下文压缩执行完毕。

```typescript
{
  errMsg?: string       // 压缩失败时的错误信息
  tokenBefore: number   // 压缩前输入 token 数
  tokenCompact: number  // 压缩后输入 token 数
  compactRate: number   // 压缩率，如 0.235 表示压缩到 23.5%
}
```

### `topic:update`

检测到对话话题更新（可用于显示标题）。

```typescript
{
  isNewTopic: boolean   // 是否为新话题，false 表示 null（无新话题）
  title: string         // 标题内容
}
```

### `goal:update`

长期目标（`/goal`）状态变化。由 `/goal <文本>` 输入、会话级接口（`updateGoal` / `pauseGoal` / `clearGoal` / `resumeGoal`）、`complete_goal` 工具、轮末续轮 / 暂停触发，状态反馈不带文案，宿主按 `reason` 展示。

```typescript
{
  goal: GoalState | null  // 当前目标；reason 为 cleared 时为 null
  reason: 'set' | 'updated' | 'round'                       // 设定 / 改文本 / 自动续轮
        | 'completed' | 'blocked'                            // 模型经 complete_goal 自报
        | 'cleared' | 'resumed'                              // 接口触发
        | 'paused' | 'error' | 'noProgress' | 'maxRounds' | 'mode' // 置 paused 的各自原因
        | 'status'                                           // 裸 /goal 的回显，非状态变化
}

interface GoalState {
  text: string
  status: 'running' | 'paused' | 'completed' | 'blocked'
  round: number        // 起始轮为 1，仅自动续轮加一
  maxRounds: number    // 初始 10，因上限暂停后 resume 时累加
  idleRounds: number   // 连续无 tool_use 的目标轮数
  summary?: string     // complete_goal 给出的总结
  createdAt: number
  updatedAt: number
}
```

- `paused` 为用户主动暂停、中断或权限拒绝；`error` / `noProgress` / `maxRounds` / `mode` 为系统置 `paused` 的各自原因，此时 `goal.status` 均为 `paused`。
- 重开会话不发此事件，宿主用 `session.getGoal()` 回填。回滚 / 分支导致目标变化时按结果发 `paused` 或 `cleared`。

### `mcp:server:status`

MCP 服务器状态变更。事件数据为 `MCPServerInfo` 对象（详见 `src/types/mcp.ts`），其中 `config` 不带 `env` / `headers`，要看配置用 `getMCPServerInfo`。

> 进程级事件，通过 `SemaCore.on` 订阅。

### `config:no_models`

启动时未配置任何可用模型时触发。

```typescript
{
  message: string     // '未配置任何模型，请先添加模型配置'
  suggestion: string  // 建议操作（当前为空字符串）
}
```
