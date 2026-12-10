import { DEFINE_SYSTEM_PROMPT } from '../prompt/define'

export type AgentMode = 'Agent' | 'Plan' | 'Design';

// 系统提示词模式：append=配置的 systemPrompt 叠加在内置提示词前（默认），replace=替换内置提示词；
// 两种模式都照常附加 memory / env / gitStatus，要关掉用 disableMemory、disableEnvContext。
// replaceAll 已废弃，等同 replace（保留取值只为兼容已有宿主）
export type SystemPromptMode = 'append' | 'replace' | 'replaceAll';

// 权限自由度档位（从低到高）
// - Ask：每次动作都询问
// - AutoEdit：项目内文件编辑自动放行，其余仍询问
// - AutoRun：在发出人工权限申请前先做自动判断，安全则放行
// - Bypass：所有工具调用直接放行，跳过全部安全检查（危险）
export type PermissionLevel = 'Ask' | 'AutoEdit' | 'AutoRun' | 'Bypass';

// UI 可见文案语言（权限面板选项、Plan 退出选项、错误提示等），与提示词语言、customRules 无关
// 新增语言：此处加值 + util/i18n 下加 <lang>.ts 并在 MESSAGES 注册（漏注册编译报错）
export const SUPPORTED_LANGUAGES = ['zh', 'en', 'de', 'fr', 'it'] as const;
export type Language = typeof SUPPORTED_LANGUAGES[number];

export interface SemaCoreConfig {
  configFile?: string;               // 构造配置文件路径（~/xx 或绝对路径）：严格 JSON，字段同本接口；构造参数里显式传的顶层键整体覆盖文件里的同名键（不深合并）；
                                     // 文件内任意位置的 { "$file": "路径" } 替换为该文件文本（~/xx、绝对路径，或相对配置文件所在目录）；
                                     // 仅构造时读一次，读不到或内容不合法抛 SemaError(CONFIG_INVALID)；实现见 conf/configFile.ts
  workingDir?: string;               // 项目绝对路径
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'none'; // 默认 'info'
  lang?: Language;                   // UI 可见文案语言，默认 'zh'；支持运行时更新，切换即时生效
  stream?: boolean;                  // 流式输出ai响应，默认 是
  thinking?: boolean;                // 流式输出ai响应，默认 否
  systemPrompt?: string;             // 系统提示
  systemPromptMode?: SystemPromptMode; // 系统提示词模式，默认 'append'；'replace' 时未配 systemPrompt 则回落 append；'replaceAll' 已废弃，等同 'replace'；仅构造时生效，不支持动态更新
  customRules?: string;              // 用户规则，不传即无规则（无默认值，与 lang 无关）
  skipFileEditPermission?: boolean;  // 是否跳过文件编辑权限检查，默认 否
  skipShellExecPermission?: boolean;  // 是否跳过run_shell执行权限检查，默认 否
  skipSkillPermission?: boolean;     // 是否跳过Skill权限检查，默认 否
  skipMCPToolPermission?: boolean;   // 是否跳过MCP工具权限检查，默认 否
  skipFetchUrlPermission?: boolean;  // 是否跳过fetch_url权限检查，默认 否
  fetchUrlBrowserUserAgent?: boolean; // fetch_url 是否以浏览器身份（Chrome User-Agent）发请求，默认 否；关闭时用工具自身标识
  skipExternalFileReadPermission?: boolean; // 是否跳过项目外文件读取权限检查，默认 否
  useTools?: string[] | null;        // 限定使用的工具（白名单）默认 null 使用所有工具
  disabledTools?: string[] | null;   // 禁用的工具（黑名单）默认 null 不禁用；与 useTools 同时传时优先生效
  agentMode?: AgentMode;             // 默认 'Agent'
  disableTopicDetection?: boolean;   // 是否禁用话题检测，默认 否
  enableInputPrediction?: boolean;   // 是否开启用户输入预测（一轮结束后用 quick 模型预测用户下一句，事件 input:predict），默认 否
  enableInputRetract?: boolean;      // 是否开启输入撤销，默认 否；开启后用户在模型产出正文前主动中断，本条输入当作没发生：
                                     // 历史不留这条输入与中断提示，发 input:retracted（替代 session:interrupted）由宿主把原文放回输入框
  disableBackgroundTasks?: boolean;  // 是否禁止后台任务（Bash后台/Agent后台/超时转后台），默认 否
  disableMemory?: boolean;           // 是否关闭内置记忆，默认 否；为 true 时系统提示词不拼记忆使用说明、首轮不注入 MEMORY.md、
                                     // 不加载 .sema/memory 目录、记忆文件的编辑豁免失效（记忆改由外部服务经 hook/MCP 提供）；
                                     // core 级配置，仅构造时生效，不支持动态更新
  disableEnvContext?: boolean;       // 是否关闭环境上下文，默认 否；为 true 时主代理与子代理的系统提示词都不拼 env（工作目录/平台/OS/shell）
                                     // 与 gitStatus，建会话也不再起 git 进程；适合没有 shell/文件工具的纯对话场景，
                                     // 仍带这类工具时需由宿主在 systemPrompt 里自行说明工作目录与平台；仅构造时生效，不支持动态更新
  enableToolSearch?: boolean;        // 是否开启工具搜索（延迟加载），默认 否；开启后仅默认工具集进入 LLM tools，
                                     // 其余内置工具与 MCP 工具通过 load_tools 按名加载；
                                     // 运行时更新于下一次用户输入生效，切换后的首次请求前缀缓存会整体失效一次
  toolSearchDefaultTools?: string[] | null; // 仅 enableToolSearch=true 时生效，且仅构造时生效（不支持动态更新，
                                     // 中途变更会导致 tools 数组中段增删，破坏前缀缓存）：默认加载（开场即可用）的工具白名单；
                                     // 不传用内置默认集；可含内置工具名与 MCP 工具全名（与 LLM tools 中的 name 一致，
                                     // 即 mcp__{server}__{tool}，如 'mcp__figma__get_file'）；
                                     // 支持 mcp__{server}__* 通配整台 server、mcp__{server}__{prefix}* 前缀通配；
                                     // 通配须具体到 server 且 server 后带 __（*、mcp__*、mcp__{server}* 不合法，warn 后忽略）
  maxSessions?: number;              // 同时存在的会话上限，不传则不限制
  usageProduct?: string;             // 使用统计的产品标识（如 sema-code-vscode、sema-code-jb、sema-webui），
                                     // 不传或空串则不采集（不建目录、不注册监听、不起定时器）；仅构造时生效

  // ---- 来源限定（见 types/host.ts）：host 域内容与各类生效的域，都只在构造时生效；插件没有 host 域，只有 scopes.plugins ----
  models?: import('./host').ModelsInput;           // 宿主内置的模型与指针；host 模型只读，查询接口不回传 apiKey
  mcpServers?: import('./host').MCPServerInput[];  // 宿主内置的 MCP 服务；查询接口里 env / headers 值打码
  hooks?: import('./host').HooksInput;             // 宿主内置的 hook（hooks.json 的 hooks 字段）
  skills?: import('./host').SkillsInput;           // 宿主内置的 skill：items 内联（正文只在内存）、dirs 明文目录
  agents?: import('./host').AgentsInput;           // 宿主内置的子代理，结构同 skills
  commands?: import('./host').CommandsInput;       // 宿主内置的命令，结构同 skills
  scopes?: import('./host').ScopesConfig;          // 各类生效的域，不写 = 全部生效；含 rules（AGENTS.md 读哪几级，[] 为都不读）

  // ---- 持久化保护 ----
  encryption?: import('./host').EncryptionConfig;  // 会话历史、hook 会话记录、快照加密；仅构造时生效，密钥只在内存
  maxCheckpointBytes?: number;       // 单文件快照捕获上限（字节），缺省 10MB，0 为不限制；随构造配置生效（不走 updateCoreConfig）。
                                     // 超过上限的文件不保存改前内容：不可回退、面板标基线不可用、放弃修改报失败，
                                     // 但"被改过"的记录仍保留；捕获本身出错（读写失败）仍是 fail-closed
  disableLLMLog?: boolean;           // 不写模型调用日志（llm_logs 与 tracks 归档）；缺省为 true（调试时传 false 打开）；支持运行期更新
  disableEventLog?: boolean;         // 不写事件日志（event 目录）；缺省：没传 encryption 为 false，传了为 true；支持运行期更新
}

// 支持动态更新的核心配置字段（从默认配置派生）
export type UpdatableCoreConfigKeys = keyof typeof defaultCoreConfig;

// 默认核心配置
export const defaultCoreConfig = {
  lang: 'zh' as Language,
  stream: false,
  thinking: false,
  skipFileEditPermission: false,
  skipShellExecPermission: false,
  skipSkillPermission: false,
  skipMCPToolPermission: false,
  skipFetchUrlPermission: false,
  fetchUrlBrowserUserAgent: false,
  skipExternalFileReadPermission: false,
  systemPrompt: DEFINE_SYSTEM_PROMPT,
  customRules: '',
  disableBackgroundTasks: false,
  enableToolSearch: false,
  enableInputPrediction: false,
  enableInputRetract: false,
  // 实际缺省由 ConfManager.setCoreConfig 决定（LLM 日志恒为 true，事件日志按是否传 encryption），
  // 这里只是让字段进入可更新键集合
  disableLLMLog: false,
  disableEventLog: false,
};

// 可更新的核心配置类型（基于默认配置）
export type UpdatableCoreConfig = Partial<typeof defaultCoreConfig>;

export interface ModelConfig {
  provider: string;
  modelName: string;
  baseURL: string;
  apiKey: string;
  maxTokens: number;
  contextLength: number;
  adapt: import('./model').AdapterType;
  thinkingHistoryPolicy?: import('./model').ThinkingHistoryPolicy;
}

export interface TaskConfig {
  main: string;
  quick: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  ownedBy?: string;
  key_doc_url?: string;
}

export interface FetchModelsParams {
  /** @deprecated core 不再内置模型列表，该字段已不使用，仅为兼容保留 */
  provider?: string;
  baseURL: string;
  apiKey: string;
  adapt: import('./model').AdapterType;
  modelsUrl?: string;
}

export interface FetchModelsResult {
  success: boolean;
  models?: ModelInfo[];
  message?: string;
  curlCommand?: string;
}

// API 连接测试结果接口
export interface ApiTestResult {
  success: boolean;
  message: string;
  curlCommand?: string;
}

// API 连接测试参数接口
export interface ApiTestParams {
  provider?: string;
  baseURL: string;
  apiKey: string;
  modelName: string;
  adapt: import('./model').AdapterType;
}

// 模型更新数据接口
export interface ModelUpdateData {
  modelName: string;
  modelList: string[];
  taskConfig: {
    main: string;
    quick: string;
    image?: string;          // 文生图模型指针，空串表示未启用
  };
  imageModelList?: string[]; // 文生图模型列表（与 modelList 分开）
  hostModels?: string[];     // 来自宿主（host 域）的模型名，含对话与文生图模型；只读，不可删改
}

// 文件引用信息
export interface FileReferenceInfo {
  type: 'file' | 'dir'
  name: string
  content: string
}

// 工具信息类型
export interface ToolInfo {
  name: string
  description: string
  status: 'enable' | 'disable'
}

// 导出 command 相关类型
export type {
  CommandScope,
  CommandConfig,
} from './command';

// 导出 skill 相关类型
export type {
  SkillScope,
  SkillConfig,
} from './skill';

// 导出 design 相关类型
export type {
  DesignSkillInfo,
  DesignSystemInfo,
  DesignSystemColor,
} from './design';

// 导出 agent 相关类型
export type {
  AgentConfig,
  AgentScope
} from './agent';

export { MAIN_AGENT_ID  } from '../manager/StateManager';

// 导出 plugin 相关类型
export type {
  PluginScopeKind,
  MarketplacePluginsInfo
} from './plugin';

// 导出 MCP 相关类型
export type {
  MCPServerConfig,
  MCPServerInfo
} from './mcp';

// 导出 Mem 相关类型
export type {
  MemoryConfig
} from './memory';

// 导出 Rule 相关类型
export type {
  RuleScope,
  RuleConfig
} from './rule';

// 导出 Task 相关类型
export type {
  BackgroundTaskType,
  TaskListItem
} from './task';

// 导出 TodoTask 相关类型
export type {
  TodoItem,
  TodoTaskStatus,
  TodoTask,
} from './todoTask';

// 导出 Cron 相关类型
export type {
  CronTask,
  CronTaskFile,
} from './cron';

// 导出使用统计相关类型
export type {
  UsageStatsData,
  UsageDayData,
  UsageTotals,
  UsageTokens,
  UsageModelStat,
  UsageToolStat,
  UsageSkillStat,
} from '../manager/UsageStatsManager';

// 导出工具名常量
export {
  TOOL_NAME_VIEW_FILE,
  TOOL_NAME_RUN_SHELL,
  TOOL_NAME_PEEK_BG_JOB,
  TOOL_NAME_STOP_BG_JOB,
  TOOL_NAME_DEL_CRON,
  TOOL_NAME_LIST_CRONS,
  TOOL_NAME_CREATE_TODO,
  TOOL_NAME_LIST_TODOS,
  TOOL_NAME_GET_TODO,
  TOOL_NAME_UPDATE_TODO,
  TOOL_NAME_CREATE_CRON,
  TOOL_NAME_PICK_OPTION,
  TOOL_NAME_PLAN_TO_AGENT,
  TOOL_NAME_FETCH_URL,
  TOOL_NAME_SEARCH_FILES,
  TOOL_NAME_SEARCH_CONTENT,
  TOOL_NAME_EDIT_NOTEBOOK,
  TOOL_NAME_SKILL,
  TOOL_NAME_SUB_AGENT,
  TOOL_NAME_WRITE_FILE,
  TOOL_NAME_PATCH_FILE,
  TOOL_NAME_GENERATE_IMAGE,
} from '../prompt/tool';

export type { CreateSessionOptions, CreateSessionResult } from './session';

// Fork / 撤销回退：预览、选项与执行结果
export type {
  ForkPreview,
  ForkFileChange,
  ForkFileEffect,
  ForkOptions,
  ForkResult,
  BranchResult,
} from './fork';

// 会话基线文件变更：面板清单、单文件 diff 与放弃修改结果
export type {
  FileChangeItem,
  FileChangeState,
  FileChangeStatus,
  FileDiffResult,
  Hunk,
  RevertFileResult,
} from './fileChange';

// 用户输入附件（processUserInput 的第三参）
export type { InputImageAttachment } from './message';

// 磁盘上的完整模型 profile，getModelProfile 返回值
export type { ModelProfile, ThinkingHistoryPolicy } from './model';

// 文生图模型：addImageModel 入参与 getImageModelProfile 返回值
export type { ImageModelConfig, ImageModelProfile } from './imageModel';

// 导出 Hook 相关类型
export type {
  HooksInfo,
  HookEntryInfo,
  HookSource,
  HookConfig,
  HookEventName,
} from './hook';

// 长期目标（/goal）：getGoal 返回值与 goal:update 事件载荷
export type { GoalState, GoalStatus, GoalInputMark } from './goal';

// 来源限定与持久化保护：构造参数里 host 域内容、生效域、加密与日志档位的类型
export type {
  ModelsInput,
  MCPServerInput,
  HooksInput,
  SkillInput,
  SkillsInput,
  AgentInput,
  AgentsInput,
  CommandInput,
  CommandsInput,
  ScopesConfig,
  EncryptionConfig,
} from './host';

// 稳定错误码：createSession 失败结果的 code 与写接口抛出的 SemaError.code
export { SemaError, ERROR_CODES } from '../util/errors';
export type { SemaErrorCode } from '../util/errors';

