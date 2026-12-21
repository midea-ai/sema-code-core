# API 与事件对照

各语言 SDK 是 Node 版 sema-core 的镜像客户端,方法名/参数名/事件名与 core 一一对应。本文按**导入与入口**、**进程级 API**、**会话级 API**、**事件**、**类型清单**五部分给出对照,方便跨语言查阅。安装与生命周期见 [SDK 概述](wiki/sdk/overview)。本文是 SDK 接口的唯一对照表,SDK 接口变更时同步更新此文。

## 一、导入与入口

core 从三个入口导出:`sema-core`(只有 `SemaCore` / `SemaSession` 两个类)、`sema-core/types`(全部对外类型与常量,含 `SemaError` / `ERROR_CODES` / `SUPPORTED_LANGUAGES`)、`sema-core/event`(事件数据)。根入口除这两个类之外不要再引入任何东西。各语言 SDK 提供对应入口,**类型名跨语言完全一致**(均 PascalCase、与 core 同名,不像方法名要按语言转写),差异只在导入语法;字段名亦保持 wire 上的 camelCase(C# 属性 PascalCase + `[JsonPropertyName]` 锚定 wire 名)。

| 入口 | Node | Python | Java | C# |
| --- | --- | --- | --- | --- |
| 主 API | `import { SemaCore } from 'sema-core'` | `from sema_core import SemaCore` | `import semacore.*;` | `using Semacore;` |
| 类型 | `import { ModelConfig } from 'sema-core/types'` | `from sema_core.types import ModelConfig` | `import semacore.type.*;` | `using Semacore.Types;` |
| 事件 | `import { TextChunkData } from 'sema-core/event'` | `from sema_core.event import TextChunkData` | `import semacore.event.*;` | `using Semacore.Events;` |

> 各入口都带 `core`、无 `com`/`github`/`sdk`。连字符仅 Node 合法;Python 用下划线 `sema_core`,Java 包名/C# 命名空间不允许连字符故写作 `semacore` / `Semacore`(C# 命名空间取品牌词一体化 PascalCase `Semacore`,避免与主类 `SemaCore` 同名冲突:`using SemaCore;` 后 `SemaCore.Start(...)` 会被解析成命名空间成员查找而编译失败)。

### 命名与形态约定

| 维度 | sema-core (Node) | Python | Java | C# |
| --- | --- | --- | --- | --- |
| 方法名 | `camelCase` | `snake_case` | `camelCase` | `PascalCase` |
| 事件订阅 | `on("session:ready", …)`(事件字符串) | 同 Node(裸字符串) | 同 Node(裸字符串) | 同 Node(裸字符串) |
| 返回数据 | 原生类型 | `dict` / `list`(TypedDict 类型化) | 强类型 DTO(同步直接返回,见下方说明) | 强类型 DTO(`Task<T>`) |
| 类型 DTO | `sema-core` / `/types` / `/event` | `sema_core` / `.types` / `.event` | `semacore.type` / `semacore.event` | `Semacore.Types` / `Semacore.Events` |

> **异步/同步形态**:Python 协程 / C# `Task` 为异步,调用需 `await`;**Java 为同步阻塞、直接返回结果**,请求方法内部阻塞、直接返回强类型 DTO,不暴露 `CompletableFuture`、无需 `join`(语义等价于其它语言的 `await` 行);各语言中 Node 侧 `void` 的方法仍无返回。⚠️ Java 会阻塞的方法不要在事件回调线程里调用(会死锁)。
>
> 下表 `sema-core` 列以 `await` 前缀标注该方法在 Node 侧即为异步;未加前缀表示 Node 侧同步。跨语言经 gRPC 桥调用必为一次往返,故「Node 同步 / SDK 跨进程」这一差异不在「差异点备注」逐条重复,备注仅记录方法名/参数名/返回值/行为上的真实差异,无则记 `—`。参数中必填项标注 `(必填)`,无参数记为 `—`。

---

## 二、进程级 API(SemaCore)

### 生命周期

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `new SemaCore(config)` | `SemaCore.start` | `SemaCore.start` | `SemaCore.Start` | `config: SemaCoreConfig` | Node 直接 new;SDK 用静态 `start()` 托管 sidecar;构造参数校验不通过抛 `CONFIG_INVALID`(见下方错误码) |
| `await dispose()` | `close` | `close` | `Close` | — | SDK 统一叫 `close`;托管实例 close 时级联杀桥 |

> **来源限定与持久化保护**(`SemaCoreConfig` 新增字段,均只在构造时生效):
> - `models` / `mcpServers` / `hooks` / `skills` / `agents` / `commands`:宿主内置的 host 域内容(类型 `ModelsInput` / `MCPServerInput[]` / `HooksInput` / `SkillsInput` / `AgentsInput` / `CommandsInput`)。host 域条目只读、同名盖掉其他域、不落盘;查询接口里 host 模型的 `apiKey` 为空串、host MCP 的 `env` / `headers` 值打码为 `***`、内联 skill / 子代理 / 命令的 `prompt` 为空串并带 `private: true`。
> - `scopes: ScopesConfig`:每一类哪些域生效(`models`: host/user;`mcp` / `hooks` / `commands`: host/user/project;`skills` / `agents`: host/builtin/user/project;`plugins`: user/project/local,`[]` 表示不加载任何插件;`rules`: user/project,规则文件 AGENTS.md 读哪几级,`[]` 表示都不读,`customRules` 不受影响)。不写 = 全部生效;写接口落到没生效的域抛 `SCOPE_DISABLED`。
> - `encryption: EncryptionConfig`(`key` 为 32 字节密钥的 base64,`keyId` 可选):会话历史、快照、hook 会话记录加密,密钥只在内存。传了之后 `disableEventLog` 缺省变为 `true`(可显式传 `false`,且支持运行期更新)。`disableLLMLog` 缺省恒为 `true`(调试时显式传 `false` 打开)。密文格式 `SEMA1:<keyId>:<nonce base64>:<AES-256-GCM 密文+tag base64>`,宿主要读时用同一把密钥自己解,SDK 不提供加解密与 skill 目录打包函数。
> - `maxCheckpointBytes: number`:单文件快照捕获上限(字节),缺省 10MB,0 为不限制;仅构造时生效(不走 `updateCoreConfig`)。超过上限的文件不保存改前内容:不可回退、面板标基线不可用、放弃修改报失败,但"被改过"的记录仍保留。
> - `configFile: string`:构造配置文件路径(`~/xx` 或绝对路径,由桥进程读取),内容是严格 JSON,字段同 `SemaCoreConfig`。`start` 里显式传的顶层键整体覆盖文件里的同名键(不深合并);文件内任意位置的 `{ "$file": "路径" }` 替换为该文件文本(`~/xx`、绝对路径,或相对配置文件所在目录)。读不到或内容不合法抛 `CONFIG_INVALID`。SDK 自带的缺省值(`workingDir` 为当前目录、`logLevel` 为 `none`)优先级低于配置文件:文件里写了就用文件的,`start` 里显式传的仍最优先。
> - 顺带:`enableLLMCache` 已删除;`enableInputPrediction`、`enableInputRetract` 补进三端 `SemaCoreConfig` / `UpdatableCoreConfig`。
>
> **稳定错误码**:桥 error 帧带 `code`,三端挂在 `SemaBridgeException` 上(Python `.code`、Java `.code()`、C# `.Code`,类型清单里的 `SemaErrorCode`),文案随 `lang` 变而 code 不变;没有对应错误码的普通错误为空。取值:`CONFIG_INVALID`(构造参数或运行期更新校验不通过)、`SCOPE_DISABLED`(写接口的目标域没生效)、`HOST_READONLY`(改的是 host 域条目)、`HISTORY_KEY_REQUIRED`(历史是密文但没传密钥)、`HISTORY_DECRYPT_FAILED`(密钥不对或密文损坏)、`HISTORY_CORRUPT`(历史文件损坏或格式不支持)、`HISTORY_BUSY`(历史已被其他写入者占用)、`HISTORY_WRITE_FAILED`(写历史失败);`HISTORY_*` 系列出现在 `createSession` 失败时。

### 会话池

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await createSession` | `create_session` | `createSession` | `CreateSession` | `opts: CreateSessionOptions` | `opts` 含 `sessionId?/agentMode?/permissionLevel?/mainModel?/quickModel?`;`mainModel`/`quickModel` 为会话级模型覆盖(profile 名,同 switchModel 参数),仅本会话生效、不持久化;`mainModel` 不传则钉住创建时刻的全局 main。Node 返回 `CreateSessionResult`(失败带 `error` 与可选 `code`);SDK 直接返回会话,失败抛 `SemaBridgeException`(code 在异常上) |
| `getSession` | `session` / `get_session` | `session` / `getSession` | `Session` / `GetSession` | `sessionId: string`(必填) | core 查池、无则 `undefined`;SDK 只造句柄、恒有返回,用时才校验存在 |
| `listSessions` | `list_sessions` | `listSessions` | `ListSessions` | — | — |
| `setActiveSession` | `set_active_session` | `setActiveSession` | `SetActiveSession` | `sessionId: string`(必填) | — |
| `closeSession` | `close_session` | `closeSession` | `CloseSession` | `sessionId: string`(必填) | — |
| `deleteSessionHistory` | `delete_session_history` | `deleteSessionHistory` | `DeleteSessionHistory` | `sessionId: string`(必填), `projectPath: string` | 删除单个会话的 core 落盘历史文件(宿主删历史条目后同步清理),该会话登记的附件里没有被其他会话登记的一并删除;`projectPath` 缺省回落到 core 的 `workingDir`,仍为空则跳过不操作(不碰全局目录) |
| `deleteProjectHistory` | `delete_project_history` | `deleteProjectHistory` | `DeleteProjectHistory` | `projectPath: string` | 删除指定项目的全部历史与快照目录,各会话登记的附件按同样规则一并删除;`projectPath` 缺省回落到 core 的 `workingDir`,仍为空则跳过不操作 |

### 进程级事件

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `on` | `on` | `on` | `On` | `event: ProcessEvent`(必填), `listener: (data) => void`(必填) | — |
| `once` | `once` | `once` | `Once` | `event: ProcessEvent`(必填), `listener: (data) => void`(必填) | — |
| `off` | `off` | `off` | `Off` | `event: ProcessEvent`(必填), `listener: (data) => void`(必填) | 也可用 `on`/`once` 返回的 `Registration.unregister()` |

### 模型管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await addModel` | `add_model` | `addModel` | `AddModel` | `config: ModelConfig`(必填), `skipValidation: boolean` | — |
| `await delModel` | `del_model` | `delModel` | `DelModel` | `modelName: string`(必填) | 被会话钉住的模型删除后,这些会话回退全局并各自收到会话级 `model:update` |
| `await switchModel` | `switch_model` | `switchModel` | `SwitchModel` | `modelName: string`(必填) | 切全局主模型指针,只影响之后创建的会话;已打开会话用 `SemaSession.switchModel` |
| `await applyTaskModel` | `apply_task_model` | `applyTaskModel` | `ApplyTaskModel` | `config: TaskConfig`(必填) | `main` 同 switchModel 只影响新会话;`quick` 不钉住,对所有会话即时生效 |
| `await getModelData` | `get_model_data` | `getModelData` | `GetModelData` | — | 全局视角;会话实际生效的模型用 `SemaSession.getModelData`;返回的 `hostModels` 为宿主传入的模型名(只读,`addModel` 同名或 `delModel` 抛 `HOST_READONLY`) |
| `getModelProfile` | `get_model_profile` | `getModelProfile` | `GetModelProfile` | `provider: string`(必填), `modelName: string`(必填) | 只读,返回磁盘上的完整 `ModelProfile`(含明文 apiKey;host 模型为空串),不存在为 null/None;不触发 `model:update` |

### 文生图模型管理

进程级,无会话级覆盖;指针在 `ModelUpdateData.taskConfig.image`,列表在 `imageModelList`,与对话模型分开存放。

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await addImageModel` | `add_image_model` | `addImageModel` | `AddImageModel` | `config: ImageModelConfig`(必填) | 返回 `ModelUpdateData` 并广播 `model:update` |
| `await delImageModel` | `del_image_model` | `delImageModel` | `DelImageModel` | `modelName: string`(必填) | 删到当前指针时回退到剩余第一个文生图模型,没有则清空停用 |
| `await switchImageModel` | `switch_image_model` | `switchImageModel` | `SwitchImageModel` | `modelName: string`(必填) | 传空串停用文生图,`generate_image` 工具随之从工具列表移除;对所有会话即时生效 |
| `getImageModelProfile` | `get_image_model_profile` | `getImageModelProfile` | `GetImageModelProfile` | `provider: string`(必填), `modelName: string`(必填) | 只读,返回 `ImageModelProfile`(含明文 apiKey),不存在为 null/None;不触发 `model:update` |

### 配置管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `updateCoreConfig` | `update_core_config` | `updateCoreConfig` | `UpdateCoreConfig` | `config: UpdatableCoreConfig`(必填) | — |
| `updateCoreConfByKey` | `update_core_conf_by_key` | `updateCoreConfByKey` | `UpdateCoreConfByKey` | `key: UpdatableCoreConfigKeys`(必填), `value: SemaCoreConfig[K]`(必填) | — |
| `updateDisabledTools` | `update_disabled_tools` | `updateDisabledTools` | `UpdateDisabledTools` | `toolNames: string[] \| null`(必填) | — |
| `getToolInfos` | `get_tool_infos` | `getToolInfos` | `GetToolInfos` | — | — |

### 工具 API

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await fetchAvailableModels` | `fetch_available_models` | `fetchAvailableModels` | `FetchAvailableModels` | `params: FetchModelsParams`(必填) | — |
| `await testApiConnection` | `test_api_connection` | `testApiConnection` | `TestApiConnection` | `params: ApiTestParams`(必填) | — |
| `getModelAdapter` | `get_model_adapter` | `getModelAdapter` | `GetModelAdapter` | `provider: string`(必填), `modelName: string`(必填), `baseURL: string`(必填) | — |
| `SemaCore.getSemaRootDir` | `SemaCore.get_sema_root_dir` | `SemaCore.getSemaRootDir` | `SemaCore.GetSemaRootDir` | — | 静态同步方法(无需实例/不走桥),返回内核落盘根目录(`SEMA_ROOT` 环境变量,缺省 `~/.sema`,仅支持绝对路径或 `~/` 子路径,无效值警告并回落 `~/.sema`,跨 Windows/macOS/Linux) |

### 插件市场管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getMarketplacePluginsInfo` | `get_marketplace_plugins_info` | `getMarketplacePluginsInfo` | `GetMarketplacePluginsInfo` | — | — |
| `await refreshMarketplacePluginsInfo` | `refresh_marketplace_plugins_info` | `refreshMarketplacePluginsInfo` | `RefreshMarketplacePluginsInfo` | — | — |
| `await addMarketplaceFromGit` | `add_marketplace_from_git` | `addMarketplaceFromGit` | `AddMarketplaceFromGit` | `repo: string`(必填) | — |
| `await addMarketplaceFromDirectory` | `add_marketplace_from_directory` | `addMarketplaceFromDirectory` | `AddMarketplaceFromDirectory` | `dirPath: string`(必填) | — |
| `await updateMarketplace` | `update_marketplace` | `updateMarketplace` | `UpdateMarketplace` | `marketplaceName: string`(必填) | — |
| `await removeMarketplace` | `remove_marketplace` | `removeMarketplace` | `RemoveMarketplace` | `marketplaceName: string`(必填) | — |
| `await installPlugin` | `install_plugin` | `installPlugin` | `InstallPlugin` | `pluginName: string`(必填), `marketplaceName: string`(必填), `scope: PluginScopeKind`(必填), `projectPath: string` | — |
| `await uninstallPlugin` | `uninstall_plugin` | `uninstallPlugin` | `UninstallPlugin` | `pluginName: string`(必填), `marketplaceName: string`(必填), `scope: PluginScopeKind`(必填), `projectPath: string` | — |
| `await enablePlugin` | `enable_plugin` | `enablePlugin` | `EnablePlugin` | `pluginName: string`(必填), `marketplaceName: string`(必填), `scope: PluginScopeKind`(必填), `projectPath: string` | — |
| `await disablePlugin` | `disable_plugin` | `disablePlugin` | `DisablePlugin` | `pluginName: string`(必填), `marketplaceName: string`(必填), `scope: PluginScopeKind`(必填), `projectPath: string` | — |
| `await updatePlugin` | `update_plugin` | `updatePlugin` | `UpdatePlugin` | `pluginName: string`(必填), `marketplaceName: string`(必填), `scope: PluginScopeKind`(必填), `projectPath: string` | — |

### Agents 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getAgentsInfo` | `get_agents_info` | `getAgentsInfo` | `GetAgentsInfo` | `concise: boolean`, `refresh: boolean` | 宿主内联的子代理 `locate` 为 `host`、`private: true`、`prompt` 为空串、无 `filePath`(Java 字段名 `isPrivate`) |
| `await addAgentConf` | `add_agent_conf` | `addAgentConf` | `AddAgentConf` | `agentConf: AgentConfig`(必填) | 目标域没生效抛 `SCOPE_DISABLED`;与 host 条目同名抛 `HOST_READONLY` |
| `await removeAgentConf` | `remove_agent_conf` | `removeAgentConf` | `RemoveAgentConf` | `name`(必填) | host 条目抛 `HOST_READONLY` |

### Skills 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getSkillsInfo` | `get_skills_info` | `getSkillsInfo` | `GetSkillsInfo` | `concise: boolean`, `refresh: boolean` | 返回含禁用项,`status: false` 表示已禁用;内置(`builtin`)与宿主(`host`)Skill `status` 恒为 `true`;宿主内联的 Skill `private: true`、`prompt` 为空串、无 `filePath`、可带 `resourceDir`(Java 字段名 `isPrivate`) |
| `await removeSkillConf` | `remove_skill_conf` | `removeSkillConf` | `RemoveSkillConf` | `name`(必填) | 内置与插件 Skill 不可移除,调用只记日志并原样返回列表;host Skill 抛 `HOST_READONLY` |
| `await enableSkill` | `enable_skill` | `enableSkill` | `EnableSkill` | `name`(必填) | 写入层跟随技能所在层(用户级技能全局生效);内置与 host Skill 不支持开关 |
| `await disableSkill` | `disable_skill` | `disableSkill` | `DisableSkill` | `name`(必填) | 写入 settings 的 `disabledSkills`(用户级+项目级并集生效);内置与 host Skill 不支持开关 |

### Commands 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getCommandsInfo` | `get_commands_info` | `getCommandsInfo` | `GetCommandsInfo` | `concise: boolean`, `refresh: boolean` | 宿主内联的命令 `locate` 为 `host`、`private: true`、`prompt` 为空串、无 `filePath`(Java 字段名 `isPrivate`) |
| `await addCommandConf` | `add_command_conf` | `addCommandConf` | `AddCommandConf` | `commandConf: CommandConfig`(必填) | 目标域没生效抛 `SCOPE_DISABLED`;与 host 条目同名抛 `HOST_READONLY` |
| `await removeCommandConf` | `remove_command_conf` | `removeCommandConf` | `RemoveCommandConf` | `name`(必填) | host 条目抛 `HOST_READONLY` |

### MCP 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getMCPServerInfo` | `get_mcp_server_info` | `getMCPServerInfo` | `GetMCPServerInfo` | — | host 条目 `scope` 为 `host`、无 `filePath`,`config.env` / `headers` 值打码为 `***` |
| `await refreshMCPServerInfo` | `refresh_mcp_server_info` | `refreshMCPServerInfo` | `RefreshMCPServerInfo` | — | — |
| `await addMCPServer` | `add_mcp_server` | `addMCPServer` | `AddMCPServer` | `mcpConfig: MCPServerConfig`(必填) | 目标域没生效抛 `SCOPE_DISABLED`;与 host 条目同名抛 `HOST_READONLY` |
| `await removeMCPServer` | `remove_mcp_server` | `removeMCPServer` | `RemoveMCPServer` | `name`(必填) | host 条目抛 `HOST_READONLY`(下面三个写接口同) |
| `await reconnectMCPServer` | `reconnect_mcp_server` | `reconnectMCPServer` | `ReconnectMCPServer` | `name`(必填) | — |
| `await disableMCPServer` | `disable_mcp_server` | `disableMCPServer` | `DisableMCPServer` | `name`(必填) | 写入 settings 的 `disabledMcpServers`(用户级+项目级并集生效),写入层跟随 server 所在层;host 条目启停只取构造入参 `enabled` |
| `await enableMCPServer` | `enable_mcp_server` | `enableMCPServer` | `EnableMCPServer` | `name`(必填) | 只从 server 所在层移除禁用记录;另一层仍禁用时不会连接 |
| `await updateMCPUseTools` | `update_mcp_use_tools` | `updateMCPUseTools` | `UpdateMCPUseTools` | `name`(必填), `toolNames: string[] \| null`(必填,null=全部可用) | 写入 settings 的 `enabledMcpServerUseTools`(用户级打底、项目级同名覆盖),写入层跟随 server 所在层;host 条目取构造入参 `useTools` |

### Memory 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getMemoryInfo` | `get_memory_info` | `getMemoryInfo` | `GetMemoryInfo` | `refresh: boolean` | 构造配置 `disableMemory` 开启时恒返回 null/None |

### Rule 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getRuleInfo` | `get_rule_info` | `getRuleInfo` | `GetRuleInfo` | `refresh: boolean` | 只读 `scopes.rules` 生效的域,都没生效时恒返回 null/None |

### Hooks 管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getHooksInfo` | `get_hooks_info` | `getHooksInfo` | `GetHooksInfo` | `refresh: boolean` | 返回合并后的 hooks 配置视图 `HooksInfo`;条目与解析错误的 `source` 取 `host` / `user` / `project` / `plugin`,来自插件时附带 `pluginName`,host 条目无 `filePath`;`user` / `project` 域没生效时对应 `ConfigPath` 为空串、`ConfigExists` 为 false;`refresh=true` 重新加载配置;每个条目带 `id` 与 `enabled` |
| `await addHook` | `add_hook` | `addHook` | `AddHook` | `hookConf: HookConfig`(必填) | 写入 `scope`(`user` / `project`)对应层的 `hooks.json`;入参不合法抛 `CONFIG_INVALID`,目标域没生效抛 `SCOPE_DISABLED`;内容相同的条目已存在时不重复写;返回最新 `HooksInfo` |
| `await removeHook` | `remove_hook` | `removeHook` | `RemoveHook` | `id`(必填) | 只能移除用户级 / 项目级条目;host 条目抛 `HOST_READONLY`,插件条目报错(只能禁用) |
| `await enableHook` | `enable_hook` | `enableHook` | `EnableHook` | `id`(必填) | host 条目抛 `HOST_READONLY` |
| `await disableHook` | `disable_hook` | `disableHook` | `DisableHook` | `id`(必填) | 写入 settings 的 `disabledHooks`(用户级+项目级并集生效),写入层跟随条目所在层(插件条目写用户级);host 条目抛 `HOST_READONLY` |

### Cron 定时任务管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getCronTasks` | `get_cron_tasks` | `getCronTasks` | `GetCronTasks` | — | — |
| `deleteCronTask` | `delete_cron_task` | `deleteCronTask` | `DeleteCronTask` | `id: string`(必填) | — |
| `enableCronTask` | `enable_cron_task` | `enableCronTask` | `EnableCronTask` | `id: string`(必填) | — |
| `disableCronTask` | `disable_cron_task` | `disableCronTask` | `DisableCronTask` | `id: string`(必填) | — |

### 使用统计

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getUsageStats` | `get_usage_stats` | `getUsageStats` | `GetUsageStats` | `opts: { product?: string }` | 返回 `UsageStatsData`(累计 + 近 366 天逐日);SDK 直接收 `product` 形参而非 `opts` 对象,缺省汇总本机全部产品;采集由构造配置 `usageProduct` 开关,未配则本进程不采集但仍可读其他产品落盘的数据 |
| `await clearUsageStats` | `clear_usage_stats` | `clearUsageStats` | `ClearUsageStats` | `product: string`(必填) | 删除该产品的统计目录,不可恢复;Java 阻塞到删除完成 |

### Design 设计资源

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getDesignSkillsInfo` | `get_design_skills_info` | `getDesignSkillsInfo` | `GetDesignSkillsInfo` | `refresh: boolean` | — |
| `await getDesignSystemsInfo` | `get_design_systems_info` | `getDesignSystemsInfo` | `GetDesignSystemsInfo` | `refresh: boolean` | — |

---

## 三、会话级 API(SemaSession)

### 事件与交互应答

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `on` | `on` | `on` | `On` | `event: string`(必填), `listener: (data) => void`(必填) | — |
| `once` | `once` | `once` | `Once` | `event: string`(必填), `listener: (data) => void`(必填) | — |
| `off` | `off` | `off` | `Off` | `event: string`(必填), `listener: (data) => void`(必填) | 也可用 `on`/`once` 返回的 `Registration.unregister()` |
| — | `wait_for` | `waitFor` | `WaitFor` | `event: string`(必填), `timeout: number`, `predicate: (data) => boolean` | SDK 独有:`once` 的 `await` 封装(加超时 / `predicate` 过滤);core 事件驱动无此需求 |
| `respondToToolPermission` | `respond_to_tool_permission` | `respondToToolPermission` | `RespondToToolPermission` | `response: ToolPermissionResponse`(必填) | — |
| `respondToPickOption` | `respond_to_pick_option` | `respondToPickOption` | `RespondToPickOption` | `response: PickOptionResponseData`(必填) | — |
| `respondToPlanExit` | `respond_to_plan_exit` | `respondToPlanExit` | `RespondToPlanExit` | `response: PlanExitResponseData`(必填) | — |

### 会话交互

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `processUserInput` | `process_user_input` | `processUserInput` | `ProcessUserInput` | `input: string`(必填), `originalInput: string`, `attachments: InputImageAttachment[]` | — |
| `interrupt` | `interrupt` | `interrupt` | `Interrupt` | — | — |

### 会话级配置

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `updateAgentMode` | `update_agent_mode` | `updateAgentMode` | `UpdateAgentMode` | `mode: AgentMode`(必填) | — |
| `updatePermissionLevel` | `update_permission_level` | `updatePermissionLevel` | `UpdatePermissionLevel` | `level: PermissionLevel`(必填) | — |
| `await switchModel` | `switch_model` | `switchModel` | `SwitchModel` | `modelName: string`(必填) | 只切本会话主模型(不落盘);生效主模型有变化时本会话收到 `model:update`。全局指针用 `SemaCore.switchModel`,只影响之后创建的会话 |
| `await getModelData` | `get_model_data` | `getModelData` | `GetModelData` | — | 会话视角:`modelName`/`taskConfig.main` 为会话生效值,`modelList`/`taskConfig.quick` 沿用全局 |

### 会话 Fork / 撤销

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `getForkPreview` | `get_fork_preview` | `getForkPreview` | `GetForkPreview` | `messageUuid: string`(必填) | — |
| `await fork` | `fork` | `fork` | `Fork` | `messageUuid: string`(必填), `options: ForkOptions` | — |
| `await branch` | `branch` | `branch` | `Branch` | `beforeMessageUuid: string` | 分支到新聊天:复制截断历史到新会话(源会话与工作区不动),返回 `BranchResult`(含新 sessionId);锚点缺省则全量复制 |

### 会话基线 diff(文件变更面板 / 放弃修改)

基线 = 本会话首次受控写入该文件之前的原始内容,由 core 在写盘前捕获并持久化;右侧 = 查询时磁盘上已保存的内容。已过滤与基线一致的文件。

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `await getFileChanges` | `await get_file_changes` | `getFileChanges` | `GetFileChanges` | — | 返回 `FileChangeItem[]`(按绝对路径去重);`status` 非 `ok` 时没有增删行 |
| `await getFileDiff` | `await get_file_diff` | `getFileDiff` | `GetFileDiff` | `filePath: string`(必填) | 返回 `FileDiffResult`;`status=ok` 时带 `baselineText` / `currentText` / `hunks`,`line` 为 1-based 首个变更行 |
| `await revertFileChanges` | `await revert_file_changes` | `revertFileChanges` | `RevertFileChanges` | `filePaths: string[]` | 放弃修改:缺省处理全部相关文件,**显式空数组表示什么都没选、不碰磁盘**;返回逐文件 `action`(`restored`/`deleted`/`failed`) |

> `state`:`modified` / `added` / `deleted` / `unchanged`(与基线一致,一般不下发)/ `unknown`(基线或当前文件状态读不出来)。
> `status`:`ok` / `binary` / `tooLarge`(超出 1MB 文本比较上限) / `baselineUnavailable`(无记录、读不出来或超过捕获上限 `maxCheckpointBytes`) / `currentUnreadable`。
> `rawChanged`:文本零增删但字节变了(编码 / BOM / 换行形式变化)。
> 元数据变化不算差异:只改编码 / 换行时 `additions`/`removals` 为 0,但带 `rawChanged`。

### 后台任务(仅本会话)

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `getTaskList` | `get_task_list` | `getTaskList` | `GetTaskList` | — | — |
| `getTaskOutput` | `get_task_output` | `getTaskOutput` | `GetTaskOutput` | `taskId: string`(必填) | 读取任务最终输出(或当前缓存输出) |
| `watchTask` | `watch_task` | `watchTask` | `WatchTask` | `taskId: string`(必填), `onDelta: (delta) => void`(必填) | — |
| `stopTask` | `stop_task` | `stopTask` | `StopTask` | `taskId: string`(必填) | — |
| `stopAllTasks` | `stop_all_tasks` | `stopAllTasks` | `StopAllTasks` | — | — |
| `transferAgentToBackground` | `transfer_agent_to_background` | `transferAgentToBackground` | `TransferAgentToBackground` | `taskId: string`(必填) | — |
| `transferAllForegroundAgents` | `transfer_all_foreground_agents` | `transferAllForegroundAgents` | `TransferAllForegroundAgents` | — | — |

### 长期目标(/goal)

设定目标只走 `processUserInput("/goal <文本>")`(需要跑第一轮,天然排队);以下接口不进输入队列、立即生效,状态变化经 `goal:update` 事件推送。四个返回值接口均返回 `GoalState | null`(无目标为 null)。

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `getGoal` | `get_goal` | `getGoal` | `GetGoal` | — | — |
| `updateGoal` | `update_goal` | `updateGoal` | `UpdateGoal` | `text: string`(必填) | 只改文本,状态、轮数不变;无目标或空文本不做事 |
| `pauseGoal` | `pause_goal` | `pauseGoal` | `PauseGoal` | — | running → paused,循环到本轮结束不再续、不中断当前轮(要立刻停请同时 `interrupt`);非 running 原样返回 |
| `resumeGoal` | `resume_goal` | `resumeGoal` | `ResumeGoal` | — | paused / blocked → running 并注入一轮续轮输入(会话空闲立即开跑,处理中则排队);其他状态原样返回 |
| `clearGoal` | `clear_goal` | `clearGoal` | `ClearGoal` | — | 删除目标记录(任何状态都可),无返回值;running 中删除循环到本轮结束不再续 |

### 资源管理

| sema-core | Python | Java | C# | 参数 | 差异点备注 |
| --- | --- | --- | --- | --- | --- |
| `dispose` | `close` | `close` | `Close` | — | SDK 统一用 `close` |

---

## 四、事件(Events)

事件名跨语言完全一致,各端都用同一个**事件字符串**订阅(如 `session.on("plan:implement", ...)`),与 Node 写法一致,SDK 不提供事件名常量。各事件的数据结构类型见[五、类型清单](#五类型清单)。

### 会话级事件

| 事件名 | 数据(参数) | 说明 |
| --- | --- | --- |
| **会话生命周期** | | |
| `session:ready` | `SessionReadyData` | 会话初始化完成;SDK 缓存重放,晚订阅也不丢 |
| `session:error` | `SessionErrorData` | 会话出错(api / fatal / 上下文超限 / model_error / compact_error) |
| `session:interrupted` | `SessionInterruptedData` | 会话被中断(如用户取消) |
| `session:cleared` | `SessionClearedData` | 会话历史被清空 |
| `state:update` | `StateUpdateData` | `idle` / `processing` |
| **输入与消息流** | | |
| `input:received` | `InputReceivedData` | 收到用户输入(处理中则入队等待);`source` 标记来源(缺省 `user`,`cron`=定时任务自动发送) |
| `input:processing` | `InputProcessingData` | 开始处理该用户输入;`source` 含义同上;`injected=true` 表示运行中的轮内注入(不开新轮,`inputId` 不能作为 fork / branch 锚点);`attachments` 每项带 `path`(原图落盘的绝对路径),宿主存档可只留 `path` |
| `input:predict` | `InputPredictData` | 用户输入预测结果(需 `enableInputPrediction` 开启;`prediction` 空串表示预计不回复,UI 应清空提示) |
| `input:retracted` | `InputRetractedData` | 输入撤销(需 `enableInputRetract` 开启):模型产出正文前用户主动中断,本条输入不进历史;与 `session:interrupted` 互斥,UI 应删掉该输入气泡并把原文放回输入框 |
| `message:text:chunk` | `TextChunkData` | 回复文本流式增量 |
| `message:thinking:chunk` | `ThinkingChunkData` | 思考内容流式增量 |
| `message:complete` | `MessageCompleteData` | 一条 AI 消息完成(完整内容 + 工具调用) |
| **工具权限与执行** | | |
| `tool:permission:request` | `ToolPermissionRequestData` | 需 `respondToToolPermission` 应答 |
| `tool:permission:auto` | `ToolPermissionAutoData` | AutoRun 档模型自动放行 |
| `tool:execution:complete` | `ToolExecutionCompleteData` | 工具执行完成(含结果);`interrupted` 为 true 表示用户中断后以部分/空结果收尾,宿主应把运行中的工具行标为已中断 |
| `tool:execution:chunk` | `ToolExecutionChunkData` | 命令执行中间态(`content` 只传 delta) |
| `tool:execution:error` | `ToolExecutionErrorData` | 工具执行出错 |
| **交互应答(问答 / Plan)** | | |
| `pick:option:request` | `PickOptionRequestData` | 需 `respondToPickOption` 应答 |
| `plan:exit:request` | `PlanExitRequestData` | 需 `respondToPlanExit` 应答 |
| `plan:implement` | `PlanImplementData` | 进入计划实施(选「清理上下文并开始编辑」时触发) |
| **子代理与后台任务** | | |
| `task:agent:start` | `TaskAgentStartData` | 子 agent 开始 |
| `task:agent:end` | `TaskAgentEndData` | 子 agent 结束 |
| `task:start` | `TaskStartData` | 后台任务开始(`RunShell` / `SubAgent` / `MCPTool`) |
| `task:end` | `TaskEndData` | 后台任务结束 |
| `task:transfer` | `TaskTransferData` | 前台转后台 |
| `task:progress` | `TaskProgressData` | 后台任务覆盖式进度更新(后一条替换前一条,用于后台 MCP 任务) |
| `todos:update` | `TodosUpdateData` | 待办列表更新(Task 工具执行后) |
| **其它状态与统计** | | |
| `topic:update` | `TopicUpdateData` | 会话话题标题更新 |
| `goal:update` | `GoalUpdateData` | 长期目标状态变化(`{ goal, reason }`):`set`/`updated`/`round` 设定 / 改文本 / 自动续轮;`completed`/`blocked` 模型自报;`cleared`/`resumed` 接口触发(`cleared` 时 `goal` 为 null);`paused`/`error`/`noProgress`/`maxRounds`/`mode` 置 paused 的各自原因;`status` 为裸 `/goal` 回显,非状态变化 |
| `compact:exec` | `CompactExecData` | 上下文压缩统计 |
| `compact:micro` | `CompactMicroData` | Micro 压缩统计(旧工具结果替换为占位符;历史未被摘要替换,UI 不应据此隐藏 transcript) |
| `conversation:usage` | `ConversationUsageData` | token 用量 |
| `file:reference` | `FileReferenceData` | 文件/目录引用解析结果 |
| `permissionLevel:update` | `PermissionLevelUpdateData` | 权限档位变更(Ask / AutoEdit / AutoRun / Bypass) |
| `model:update` | `ModelUpdateData` | 本会话生效主模型变化(`session.switchModel`,或被钉住的模型被删除后回退全局);与下方进程级同名广播互不重复 |
| `quickchat:response` | `quickchatResponseData` | 旁路问答,不影响主对话 |
| `hook:notice` | `HookNoticeData` | hook 提示(`kind`: `systemMessage` 展示 / `warning` 告警 / `blocked` 输入被拦截),展示给用户、不进模型上下文 |

### 进程级事件

通过 `SemaCore.on` 订阅(不绑定 sessionId)。

| 事件名 | 数据(参数) | 说明 |
| --- | --- | --- |
| `cron:update` | `CronUpdateData` | 定时任务列表变化 |
| `mcp:server:status` | `MCPServerStatusData` | MCP server 状态变更;所有条目的 `config` 都不带 `env` / `headers` |

### 桥合成事件(SDK 专有)

core 无此事件,由 gRPC 桥合成,仅在 SDK 侧存在。

| 事件名 | 数据(参数) | 说明 |
| --- | --- | --- |
| `model:update` | 模型数据 | 全局模型变更(`addModel`/`delModel`/`switchModel`/`applyTaskModel`)跨连接广播(进程级,`SemaCore.on` 订阅) |
| `task:watch:delta` | `{taskId, delta}` | `watchTask` 流式输出,内部使用 |

---

## 五、类型清单

导入写法见[一、导入与入口](#一导入与入口);下列符号名在各语言中完全一致,按语言换用对应入口即可。

### 主入口 `sema-core`

```
SemaCore, SemaSession                                        // 主类:进程级 / 会话级
```

### 类型与常量 `sema-core/types`

```
Language, SUPPORTED_LANGUAGES                                // UI 文案语言 / 可选语言常量(值)
SemaError, ERROR_CODES                                       // Node 专有:带稳定错误码的异常(值) / 错误码常量;SDK 侧对应 SemaBridgeException.code + types 的 SemaErrorCode
CreateSessionOptions, CreateSessionResult                    // 建会话入参 / 结果(ok + sessionId | error + code)
InputImageAttachment                                         // 用户输入图片附件(base64,processUserInput 第三参)
GoalState, GoalStatus, GoalInputMark                         // 长期目标:状态 / 状态取值 / 气泡标记
ForkPreview, ForkFileChange, ForkFileEffect, ForkOptions, ForkResult, BranchResult  // Fork:预览 / 文件改动项 / 改动语义 / 选项 / 结果 / 分支结果
FileChangeItem, FileChangeState, FileChangeStatus, FileDiffResult, Hunk, RevertFileResult  // 会话基线 diff:面板条目 / 状态 / 可比性 / 详情 / hunk / 放弃修改结果
AgentMode, PermissionLevel, SystemPromptMode                 // Agent 模式 / 权限档位 / 系统提示词模式
SemaCoreConfig, UpdatableCoreConfig, UpdatableCoreConfigKeys // Core 配置 / 可更新子集 / 可更新键名
ModelsInput, MCPServerInput, HooksInput                      // host 域内容:模型与指针 / MCP 服务 / hook(事件名 → HookGroupInput[],Java/C# 为 Map/Dictionary)
HookGroupInput, HookCommandInput                             // host hook:matcher 组 / 单条命令
SkillInput, SkillsInput, AgentInput, AgentsInput, CommandInput, CommandsInput  // host 域内容:内联 skill / 子代理 / 命令(单项 / items+dirs)
ScopesConfig, EncryptionConfig, SemaErrorCode                // 生效域 / 加密 / 稳定错误码
ModelConfig, ModelProfile, TaskConfig, ModelInfo, ModelUpdateData // 模型:配置 / 磁盘完整 profile / 主快(image)指针 / 模型项 / 变更结果(含 imageModelList、hostModels)
ImageModelConfig, ImageModelProfile                          // 文生图模型:配置 / 磁盘完整 profile
FetchModelsParams, FetchModelsResult                         // 拉取可用模型:参数 / 结果
ApiTestParams, ApiTestResult                                 // API 连通测试:参数 / 结果
ToolInfo, FileReferenceInfo                                  // 工具信息 / 文件引用
AgentConfig, AgentScope                                      // Agents:配置(含 private)/ 作用域(含 host)
SkillConfig, SkillScope                                      // Skills:配置(含 status 启用态、private、resourceDir)/ 作用域(含 host)
CommandConfig, CommandScope                                  // Commands:配置(含 private)/ 作用域(含 host)
MCPServerConfig, MCPServerInfo                               // MCP:配置 / 运行信息(scope 含 host)
MemoryConfig, RuleConfig, RuleScope                          // Memory / Rule(含作用域)
HookConfig, HooksInfo, HookEntryInfo                         // Hooks:新增入参 / 配置视图 / 条目(含 id、enabled 启用态)
DesignSkillInfo, DesignSystemInfo, DesignSystemColor         // Design:技能 / 系统 / 色板项
PluginScopeKind, MarketplacePluginsInfo                      // 插件市场:作用域 / 汇总信息
CronTask, CronTaskFile                                       // Cron:任务 / 持久化文件
UsageStatsData, UsageDayData, UsageTotals, UsageTokens       // 使用统计:总览 / 单日 / 累计 / token 三分量
UsageModelStat, UsageToolStat, UsageSkillStat                // 使用统计:按模型 / 工具 / skill 的聚合项
TaskListItem                                                 // 后台任务列表项
TodoItem, TodoTask, TodoTaskStatus                           // 待办:精简项 / 完整任务 / 状态
GoalState, GoalStatus                                        // 长期目标(/goal):状态对象 / 状态枚举
CreateSessionOptions, CreateSessionResult                    // 会话创建:选项 / 结果(失败项含 error 与可选 code)
ForkOptions, ForkPreview, ForkResult, ForkFileChange, ForkFileEffect  // 会话 Fork/撤销:选项/预览/结果/文件改动/改动类型
FileChangeItem, FileDiffResult, FileChangeState, FileChangeStatus      // 会话基线 diff:面板条目/单文件详情/状态枚举/可比较状态枚举
Hunk, RevertFileResult, RevertFileAction                              // diff hunk(与 structuredPatch 同构) / 放弃修改逐文件结果/动作枚举
InputImageAttachment                                         // 图片附件(processUserInput);input:processing 回吐时多带 path(原图落盘路径)
MAIN_AGENT_ID                                                // 常量:主代理 agentId
```

> `Fork*` 与 `InputImageAttachment` 归 `types` 入口(Python 已如此;Node 侧 `index.ts` 待同步,原在主入口导出)。
>
> `defaultCoreConfig`(含超大默认 systemPrompt)与 `TOOL_NAME_*` 常量暂未纳入 SDK,如需再议。
>
> `systemPromptMode`:`'append'`(默认,配置的 systemPrompt 叠加在内置提示词前)| `'replace'`(替换内置系统提示词);两种模式都照常附加 memory / env / gitStatus,要关掉用 `disableMemory`、`disableEnvContext`;replace 未配 systemPrompt 时回落 append。仅构造时生效,不支持动态更新。`'replaceAll'` 已废弃,传入等同 `'replace'`(三端枚举保留该取值只为兼容)。
>
> `disableMemory`:关闭内置记忆(系统提示词不拼记忆使用说明、首轮不注入 MEMORY.md、不读 `.sema/memory`、记忆文件编辑豁免失效),记忆改由外部服务经 hook/MCP 提供。仅构造时生效,不支持动态更新。
>
> `disableEnvContext`:关闭环境上下文(主代理与子代理的系统提示词都不拼 env 与 gitStatus,建会话不起 git 进程),适合没有 shell / 文件工具的纯对话场景;仍带这类工具时由宿主在 systemPrompt 里说明工作目录与平台。仅构造时生效,不支持动态更新。
>
> `private` 字段:Java 里 `private` 是关键字,三个配置 record 的组件名为 `isPrivate`(`@SerializedName("private")` 锚定 wire 名);Python / C# 保持 `private` / `Private`。`HooksInput` 在 Java / C# 没有独立类型,`SemaCoreConfig.hooks` 直接是 `Map<String, List<HookGroupInput>>` / `Dictionary<string, List<HookGroupInput>>`。

### 事件数据 `sema-core/event`

```
SessionReadyData, SessionInterruptedData, SessionErrorData, SessionClearedData  // 会话:就绪/中断/错误/清空
AppSessionState, StateUpdateData                             // 运行状态:状态枚举 / 更新事件
InputReceivedData, InputProcessingData, InputPredictData, InputRetractedData     // 用户输入:已接收 / 开始处理 / 下一句预测 / 已撤销
ThinkingChunkData, TextChunkData, MessageCompleteData        // AI 消息:思考增量 / 文本增量 / 完成
ToolPermissionRequestData, ToolPermissionAutoData, ToolPermissionResponse  // 工具权限:请求 / 自动放行 / 应答
ToolExecutionCompleteData, ToolExecutionChunkData, ToolExecutionErrorData   // 工具执行:完成 / 中间态 / 错误
TodosUpdateData, PermissionLevelUpdateData, TopicUpdateData  // 待办更新 / 档位更新 / 主题更新
GoalUpdateData, GoalUpdateReason                             // 长期目标更新:载荷 / 原因枚举
Usage, ConversationUsageData, CompactExecData, CompactMicroData  // 用量 / 对话用量 / 压缩统计 / micro 压缩统计
FileReferenceData                                           // 文件引用
PickOptionQuestion, PickOptionRequestData, PickOptionResponseData  // 问答:题型(判别联合) / 请求 / 应答
PlanExitRequestData, PlanExitResponseData, PlanImplementData       // Plan 模式:退出请求 / 应答 / 实施
TaskAgentStartData, TaskAgentEndData                        // 子代理:开始 / 结束
CronTaskStatus, TaskStartData, TaskEndData, TaskTransferData, TaskProgressData // 后台任务:状态 / 开始 / 结束 / 转后台 / 进度更新
quickchatResponseData                                       // quickchat 旁路问答
CronUpdateData, MCPServerStatusData                         // 进程级事件数据:cron 变更 / MCP 状态
ProcessEvent                                                // 进程级事件名联合
```

> `EventListener` / `EventBusInterface`(core 的 JS 事件总线接口)不镜像,各 SDK 有各自的 `on`/`once`/`wait_for` 订阅模型。判别联合 `PickOptionQuestion` 建 tagged 层级(Python `Union` + `Literal`,Java sealed 层级,C# 多态 record)。
