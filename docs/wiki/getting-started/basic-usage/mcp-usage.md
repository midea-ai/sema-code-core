# MCP 使用指南

MCP（Model Context Protocol）是一种标准协议，允许为 AI 扩展自定义工具能力。通过 MCP，任何外部服务都能以标准化方式为 Sema 提供工具。

<figure align="center">
  <img src="https://github.com/midea-ai/sema-code-core/releases/download/docs-assets/mcp.png" alt="model-list">
  <figcaption>Sema Code vscode 插件页面截图</figcaption>
</figure>

![MCP 演示](https://github.com/midea-ai/sema-code-core/releases/download/docs-assets/mcp.gif)


## 快速开始

### 添加第一个 MCP 服务器

```javascript
// 添加 sequential-thinking 服务器（npx 方式）
await sema.addMCPServer({
  name: 'sequential-thinking',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
  scope: 'user',  // 'user' | 'project' | 'local' | 'plugin'
})

// 添加 filesystem 服务器
await sema.addMCPServer({
  name: 'filesystem',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
  scope: 'project',
})
```

## MCPServerConfig 接口

```typescript
interface MCPServerConfig {
  name: string                          // 服务器唯一名称
  description?: string                  // 服务描述
  transport: 'stdio' | 'sse' | 'http'   // 传输方式
  enabled?: boolean                     // 是否启用，默认 true
  useTools?: string[] | null            // 过滤工具列表，null 表示所有

  // stdio 模式
  command?: string                      // 可执行命令
  args?: string[]                       // 命令参数
  env?: Record<string, string>          // 环境变量

  // sse / http 模式
  url?: string                          // 服务地址
  headers?: Record<string, string>      // 请求头

  scope: 'user' | 'project' | 'local' | 'plugin'  // 作用域
}
```

## 配置文件位置与优先级

MCP 配置从多个来源加载，按优先级从高到低，后加载的覆盖先加载的：

| 优先级 | 来源 | 配置文件路径 |
|-------|------|-------------|
| 1（最高） | Sema 项目级 | `<project>/.sema/.mcp.json` |
| 2 | Sema 用户级 | `~/.sema/.mcp.json` |
| 3 | 插件 MCP | 已启用插件的 MCP 组件 |

> **注意**：
> - 插件来源的 MCP 服务器名称格式为 `plugin:插件名:server 名`
> - 服务启用/禁用状态保存在 `.sema/settings.json` 的 `disabledMcpServers` 字段
> - 工具过滤配置保存在 `.sema/settings.json` 的 `enabledMcpServerUseTools` 字段

## 管理 MCP 服务器

### 添加服务器

```javascript
// stdio 模式（本地子进程，推荐）
await sema.addMCPServer({
  name: 'time',
  transport: 'stdio',
  command: 'uvx',
  args: ['mcp-server-time'],
  scope: 'project',
})

// HTTP 模式
await sema.addMCPServer({
  name: 'remote-search',
  transport: 'http',
  url: 'https://mcp.example.com/api',
  headers: { Authorization: 'Bearer xxx' },
  scope: 'user',
})

// SSE 模式
await sema.addMCPServer({
  name: 'streaming-service',
  transport: 'sse',
  url: 'https://mcp.example.com/sse',
  scope: 'user',
})
```

### 移除服务器

```javascript
await sema.removeMCPServer('sequential-thinking')
```

### 重新连接

```javascript
await sema.reconnectMCPServer('time')
```

### 启用/禁用

```javascript
// 禁用（不断开配置，仅标记为不生效）
await sema.disableMCPServer('time')

// 启用（会尝试连接）
await sema.enableMCPServer('time')
```

### 限定工具列表

```javascript
// 仅允许 filesystem 服务器使用 read_file 和 write_file 工具
await sema.updateMCPUseTools('filesystem', ['read_file', 'write_file'])

// 恢复使用所有工具
await sema.updateMCPUseTools('filesystem', null)
```

## 查看 MCP 服务器

### 获取服务器信息

```javascript
// 获取（含缓存）
const servers = await sema.getMCPServerInfo()

// 强制刷新（从磁盘重新加载并连接）
const fresh = await sema.refreshMCPServerInfo()

// 遍历查看
servers.forEach(s => {
  console.log(`${s.config.name} [${s.scope}] ${s.connectStatus}`)
  console.log(`  启用状态：${s.status}`)
  console.log(`  可用工具：${s.capabilities?.tools?.length ?? 0}`)
  if (s.error) {
    console.log(`  错误：${s.error}`)
  }
})
```

### MCPServerInfo 接口

```typescript
interface MCPServerInfo {
  config: MCPServerConfig                    // 服务器配置
  connectStatus: 'disconnected' | 'connecting' | 'connected' | 'error'  // 连接状态
  capabilities?: {                           // 服务器能力
    tools?: MCPToolDefinition[]
  }
  connectedAt?: number                       // 连接时间戳
  status: boolean                            // 是否启用（≠ 是否已连接）
  error?: string                             // 错误信息
  scope?: 'user' | 'project' | 'local' | 'plugin'
  filePath?: string                          // 配置文件路径
}
```

### MCPToolDefinition 接口

```typescript
interface MCPToolDefinition {
  name: string
  description?: string
  toolParams: {
    type: 'object'
    properties?: Record<string, any>
    required?: string[]
  }
}
```

## 工具命名规则

MCP 工具在 Sema 中以 `mcp__{server}__{tool}` 格式引用（server 名中的冒号转为下划线）：

```
服务器名：filesystem
工具名：  read_file
引用名：  mcp__filesystem__read_file

插件来源：plugin:my-plugin:search → mcp__plugin_my-plugin_search__{tool}
```

在对话中直接使用 `mcp__filesystem__read_file` 即可调用该工具。

### 调用期间的中断、运行中提示与空闲转后台

- MCP 工具支持用户中断：中断信号会透传给 MCP SDK，本地立即结束本次调用并向服务器发送取消通知；服务器是否真正停止取决于其实现，迟到的结果会被丢弃。中断后以空结果正常收尾，`tool:execution:complete` 事件带 `interrupted: true`。
- 服务器发来的进度通知（`notifications/progress`）在前台逐条转为 `tool:execution:chunk` 事件，内容为服务器的 `message`，没有则为 `progress/total`。调用超过 3 秒仍未返回且没收到过进度时，补发一条自建的运行中提示；短调用不发。
- 主代理且未禁用后台任务（`disableBackgroundTasks` 为 false）且本会话后台任务未达上限时：单次调用空闲 1 分钟（无响应且无新进度，每收到一次进度重新计时）自动转入后台托管（触发 `task:start`，释放主对话，不再受主对话中断影响），后台期间后续进度以覆盖式 `task:progress` 推送，完成后通过 `task:end` 和 `[task-notification]` 唤醒模型继续处理（支持携带归一化后的图片结果）。不可转后台场景（子代理、禁用后台任务或配额已满）仍按空闲 2 分钟超时报错。

## 实时事件监听

服务器状态变化时会触发 `mcp:server:status` 事件：

```javascript
sema.on('mcp:server:status', (info) => {
  console.log(`MCP [${info.config.name}] 状态变化 → ${info.connectStatus}`)
  
  if (info.connectStatus === 'connected') {
    console.log(`  连接成功，可用工具：${info.capabilities?.tools?.length ?? 0}`)
  } else if (info.connectStatus === 'error') {
    console.log(`  连接错误：${info.error}`)
  }
})
```

## 配置文件示例

### 用户级配置（~/.sema/.mcp.json）

```json
{
  "mcpServers": {
    "sequential-thinking": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"]
    },
    "time": {
      "transport": "stdio",
      "command": "uvx",
      "args": ["mcp-server-time"]
    }
  }
}
```

### 项目级配置（<project>/.sema/.mcp.json）

```json
{
  "mcpServers": {
    "filesystem": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "remote-api": {
      "transport": "http",
      "url": "https://api.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN"
      }
    }
  }
}
```

### 变量展开

`.mcp.json` 条目的 `command`、`args`、`env`、`url`、`headers` 支持两类变量，加载时展开：

- `${VAR}` / `${VAR:-默认值}`：环境变量，取值顺序为 进程环境 < 用户级 settings.json 的 `env` < 项目级 `env`，未定义且无默认值时原样保留。修改 settings 的 `env` 后需重启服务生效。
- `${SEMA_PLUGIN_ROOT}`：该 `.mcp.json` 所属根目录。插件自带的配置展开为插件安装目录，`<project>/.sema/.mcp.json` 展开为项目根。按通用插件格式编写的现成插件，其根目录变量同样会被识别，无需改动。

```json
{
  "mcpServers": {
    "my-plugin-server": {
      "transport": "stdio",
      "command": "node",
      "args": ["${SEMA_PLUGIN_ROOT}/server/index.js"],
      "env": { "API_KEY": "${MY_API_KEY:-}" }
    }
  }
}
```

### 项目级设置（<project>/.sema/settings.json）

```json
{
  "disabledMcpServers": ["time"],
  "enabledMcpServerUseTools": {
    "filesystem": ["read_file", "write_file", "list_directory"]
  }
}
```