/**
 * WebUI 共享类型：注册表 / 会话快照 / 消息块 / 协议帧。
 * 服务端与前端共用，仅依赖纯类型，不 import sema-core 运行时。
 */
import type { Language } from './lang';

export type AgentMode = 'Agent' | 'Plan' | 'Design';
/** WebUI 可选权限档位：不开放 Ask，最低 AutoEdit，默认 Bypass */
export type PermissionLevel = 'AutoEdit' | 'AutoRun' | 'Bypass';
export const PERMISSION_LEVELS: PermissionLevel[] = ['AutoEdit', 'AutoRun', 'Bypass'];
export const DEFAULT_PERMISSION_LEVEL: PermissionLevel = 'Bypass';
/** 归一化历史/外部值：Ask 及未知值 → AutoEdit */
export function normalizeLevel(l: any): PermissionLevel {
  return (PERMISSION_LEVELS as string[]).includes(l) ? l as PermissionLevel : 'AutoEdit';
}
export type SessionState = 'idle' | 'processing';

// ==================== 注册表 ====================

/** 侧边栏项目分组默认展示的项目数；显示顺序排在这之内的项目不参与超限退场 */
export const PROJECTS_PREVIEW = 10;

export interface ProjectRecord {
  id: string;
  name: string;
  workingDir: string;
  /** 目录是否由 WebUI 创建管理（导入的外部目录为 false） */
  managedWorkingDir?: boolean;
  createdAt: number;
  lastActiveAt: number;
}

export interface SessionRecord {
  id: string;
  title: string;
  projectId?: string;
  workingDir: string;
  /** 目录由 WebUI 创建并管理；仅最后一个目录引用删除时才可清理 */
  managedWorkingDir?: boolean;
  /** 从哪个聊天分支而来（用于来源跳转） */
  branchedFromSessionId?: string;
  createdAt: number;
  lastActiveAt: number;
  agentMode: AgentMode;
  permissionLevel: PermissionLevel;
}

export interface Registry {
  schemaVersion: 1;
  /** projects 的数组顺序即侧边栏显示顺序（新项目插最前，拖动调整，不随活跃时间变化）；旧数据无该标记，加载时按最近活跃排一次定为初始顺序 */
  projectsOrdered?: boolean;
  projects: ProjectRecord[];
  sessions: SessionRecord[];
}

/** 默认 AI 助手角色定位（coreConfig.systemPrompt 的默认值，留空保存时回落） */
export const DEFAULT_SYSTEM_PROMPT = "You are SemaWork, an Agent AI for work.";

export const PREVENT_SLEEP_MODES = ['off', 'ac', 'always'] as const;
export type PreventSleepMode = typeof PREVENT_SLEEP_MODES[number];

/** WebUI 全局设置（落盘 ~/.sema/webui/settings.json） */
export interface WebUISettings {
  coreConfig: {
    /** 界面语言，同时透传给 core 驱动其 UI 文案；切换时内置默认的 customRules 随之切换（见 registry.updateSettings） */
    lang: Language;
    stream: boolean;
    thinking: boolean;
    systemPrompt: string;
    customRules: string;
    skipFileEditPermission: boolean;
    skipShellExecPermission: boolean;
    skipSkillPermission: boolean;
    skipMCPToolPermission: boolean;
    skipFetchUrlPermission: boolean;
    skipExternalFileReadPermission: boolean;
    disableBackgroundTasks: boolean;
    enableToolSearch: boolean;
    enableInputPrediction: boolean;
  };
  defaultAgentMode: AgentMode;
  defaultPermissionLevel: PermissionLevel;
  /** 停用的内置工具名（黑名单，全局生效；空 = 全部可用）。不放进 coreConfig：core 的 updateCoreConfig 不认该键，
   * 改由 worker 启动时并入构造参数、运行时经 core.updateDisabledTools 广播到全部 worker */
  disabledTools?: string[] | null;
  /** core worker 进程硬上限（配置 worker 不计入）；缺省 8，服务端 clamp 到 [2,16] */
  maxWorkers?: number;
  /** 运行任务时阻止系统睡眠（仅桌面版生效）：off 关闭（缺省）/ ac 仅接电源时 / always 始终 */
  preventSleep?: PreventSleepMode;
  /** 浏览器控制开关（与 IDE 插件同名键）：只由 /api/browser-control 在装/删 skill 与 MCP 全部成功后写入，PUT /api/settings 忽略该键 */
  enableBrowserControl?: boolean;
  /** 已处理过的默认安装技能 id（清单 card.defaultInstall）：只由服务端启动时的默认安装追加，PUT /api/settings 忽略该键；记过的 id 用户卸载后不再重装 */
  defaultSkillsInstalled?: string[];
  /** 上次同步内置资源时的 webui 版本：启动时与当前版本不等即视为升级后首次启动，把 defaultInstall 技能与浏览器控制的 skill/MCP 按安装包覆盖到用户级；只由服务端写入，PUT /api/settings 忽略该键 */
  builtinResourcesVersion?: string;
}

/** GET/POST /api/browser-control：enabled 即 settings.enableBrowserControl */
export interface BrowserControlState { enabled: boolean }

// ==================== 输入框辅助 ====================

/** @ 文件引用搜索结果（相对 workingDir 的路径） */
export interface FileSearchItem { path: string; isDirectory: boolean }

/** / 面板条目：内置命令 / 自定义命令 / 技能 / 子代理 */
export interface SlashItem {
  name: string;
  description: string;
  category: 'command' | 'skill' | 'agent';
  /** 参数提示（自定义命令） */
  argumentHint?: string;
  /** 选中后直接发送（内置 clear/compact） */
  send?: boolean;
}

/** session.getCommandsInfo 返回：由该会话目录的 worker 给出，含项目级 .sema 配置 */
export interface CommandsInfo { commands: SlashItem[]; skills: SlashItem[]; agents: SlashItem[] }

/** 生态市场卡片：webui/resources/ 内置资源 + 用户级安装状态（同名即视为已安装） */
export interface EcoItem {
  id: string;
  kind: 'skill' | 'mcp';
  name: string;
  description: string;
  category?: string;
  /** skill：SKILL.md frontmatter 的 name（core 按它加载），可能与安装目录名 id 不同 */
  skillName?: string;
  /** 远程资源：来源仓库（owner/name）及可跳转的 GitHub 页面地址 */
  repo?: string;
  repoUrl?: string;
  installed: boolean;
}

/** 已安装页：用户级 skill（id 为 ~/.sema/skills/ 下的目录名；enabled 按用户级 settings 的 disabledSkills） */
export interface EcoInstalledSkill { id: string; name: string; description: string; enabled: boolean; title?: string }
/** 已安装页：用户级 MCP server（enabled 按用户级 settings 的 disabledMcpServers；
 * useTools 按用户级 settings 的 enabledMcpServerUseTools，undefined/null = 全部可用） */
export interface EcoInstalledMcp { id: string; name: string; description: string; enabled: boolean; config: any; title?: string; useTools?: string[] | null }
export interface EcoInstalled { skills: EcoInstalledSkill[]; mcp: EcoInstalledMcp[] }
/** MCP server 探测到的单个工具（展开行懒加载） */
export interface EcoMcpTool { name: string; description?: string }
/** 已安装 MCP 的实时连接状态（来自配置 worker 里 core 的常驻连接）；tools 仅在 core 已拿到 capabilities 时有值；
 *  filePath 为 core 拼好的 "路径:起始行-结束行" 定位串（找不到范围时为纯路径） */
export interface EcoMcpStatus { id: string; connectStatus: 'disconnected' | 'connecting' | 'connected' | 'error'; error?: string; filePath?: string; tools?: EcoMcpTool[] }

// ==================== Design 设计资源 ====================

export interface DesignSkillInfo {
  folderName: string;
  filePath: string;
  name: string;
  description: string;
}

export interface DesignSystemColor {
  key: string;
  value: string;
}

export interface DesignSystemInfo {
  folderName: string;
  filePath: string;
  name: string;
  description: string;
  swatches?: DesignSystemColor[];
  colors: DesignSystemColor[];
}

export type DesignResourceKind = 'system' | 'skill';

/** DesignHub 市场卡片（仓库包维度，对齐 VSCode 插件 DesignCatalogManager） */
export interface CatalogDesignItem {
  id: string;
  kind: DesignResourceKind;
  name: string;
  subtitle?: string;
  description: string;
  repo: string;
  subPath: string;
  repoUrl: string;
  installed: boolean;
  installedCount: number;
  /** 自动一并安装的依赖包名称（来自资源 JSON 的 requires） */
  requires?: string[];
  /** 自动一并安装的依赖包 id，供前端同步展示安装中状态 */
  requiresIds?: string[];
}

/** 右栏「扩展」标签：该会话目录 worker 里 core 实际生效的规则 / 记忆 / 技能 / MCP / Hooks（项目级 + 用户级 + 插件，各标层级） */
/** 规则：core 只返回生效的一份（项目级 AGENTS.md 覆盖用户级） */
export interface ExtRule { locate: 'user' | 'project'; filePath: string; prompt: string }
export interface ExtMemory { prompt: string; FilePath?: string; refFilePath?: string[] }
// 以下作用域里的 builtin：core 内置与宿主注入（core 的 host）在界面层统一算内置，只读
/** 技能：enabled 为用户级 + 项目级 disabledSkills 并集后的结果 */
export interface ExtSkill { name: string; description: string; locate: 'user' | 'project' | 'plugin' | 'builtin'; filePath?: string; enabled: boolean }
/** MCP：filePath 同 EcoMcpStatus 的定位串；useTools null = 全部工具可用 */
export interface ExtMcp {
  name: string; scope: 'local' | 'project' | 'user' | 'plugin' | 'builtin'; summary: string; enabled: boolean;
  connectStatus: EcoMcpStatus['connectStatus']; error?: string; filePath?: string; tools?: EcoMcpTool[]; useTools?: string[] | null;
}
/** Hook 条目：filePath 为所属配置文件的 "路径:起始行-结束行"（事件块粒度），旧版 core 无此字段 */
/** 钩子条目：id 为 core 按内容算出的标识（启停入参）；enabled 按两层 settings.disabledHooks 并集，内置（宿主注入）恒为启用 */
export interface ExtHook {
  id: string; enabled: boolean;
  event: string; source: 'user' | 'project' | 'plugin' | 'builtin'; pluginName?: string; matcher?: string; command: string; timeout?: number;
  status: 'ok' | 'skipped' | 'invalid'; statusReason?: string; filePath?: string;
}
export interface ExtHooks {
  entries: ExtHook[];
  parseErrors: Array<{ source: string; pluginName?: string; message: string }>;
  userConfigPath: string; projectConfigPath: string; userConfigExists: boolean; projectConfigExists: boolean;
}
/** 内置工具（core 当前环境可用的）：enabled 按 settings.disabledTools 黑名单 */
export interface ExtTool { name: string; description: string; enabled: boolean }
/** 子代理：含内置；只读无开关（core 对子代理只有增删）；tools '*' 为全部工具；model 'quick' 以外都按主模型 */
export interface ExtAgent { name: string; description: string; locate: 'user' | 'project' | 'plugin' | 'builtin'; filePath?: string; model?: string; tools: string[] | '*' }
/** 斜杠命令：只读无开关（core 对命令只有增删）；argumentHint 已拼成一行 */
export interface ExtCommand { name: string; description: string; argumentHint?: string; locate: 'user' | 'project' | 'plugin' | 'builtin'; filePath?: string }
export interface ExtensionsInfo {
  rule: ExtRule | null; memory: ExtMemory | null; skills: ExtSkill[]; commands: ExtCommand[]; agents: ExtAgent[]; builtinTools: ExtTool[]; mcp: ExtMcp[]; hooks: ExtHooks;
}

// ==================== 消息块 ====================

export interface Usage {
  useTokens: number;
  maxTokens: number;
  promptTokens: number;
  cacheReadTokens?: number;  
  cacheWriteTokens?: number; 
}

export interface TodoItem {
  id?: string;
  content?: string;
  status?: string;
  [k: string]: any;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface DiffContent {
  type: 'diff' | 'new';
  patch: Hunk[];
  diffText?: string;
}

/** 相对会话基线的文件状态；'unchanged' 与基线一致、'unknown' 无法判断（与 sema-core FileChangeItem 同构） */
export type FileChangeState = 'modified' | 'added' | 'deleted' | 'unchanged' | 'unknown';

/** 能否做文本比较；非 'ok' 时只展示状态文案、不给增删数字 */
export type FileChangeStatus = 'ok' | 'binary' | 'tooLarge' | 'baselineUnavailable' | 'currentUnreadable';

/** 会话级文件变更条目（core getFileChanges）：本会话受控写入过、已过滤与基线一致的文件 */
export interface FileChangeItem {
  /** 绝对路径 */
  filePath: string;
  /** 展示路径：项目内相对、项目外绝对 */
  displayPath: string;
  state: FileChangeState;
  status: FileChangeStatus;
  /** 基线侧文件是否存在（新建文件为 false） */
  baselineExists: boolean;
  /** status === 'ok' 时的净增行数 */
  additions?: number;
  /** status === 'ok' 时的净删行数 */
  removals?: number;
  /** status === 'ok' 时的首个变更行（新文件侧 1-based），仅用于滚动定位 */
  line?: number;
  /** 文本增删为零但原始字节变了（编码 / BOM / 换行形式变化） */
  rawChanged?: boolean;
}

/** 单文件基线 diff（core getFileDiff）：在条目基础上带当前是否存在与文本/hunk */
export interface FileDiffResult extends FileChangeItem {
  currentExists: boolean;
  baselineText?: string;
  currentText?: string;
  /** status === 'ok' 时的 hunk，WebUI 用它渲染彩色代码 */
  hunks?: Hunk[];
}

/** 「放弃修改」单文件结果 */
export interface RevertFileResult {
  filePath: string;
  displayPath: string;
  /** restored 写回基线内容；deleted 删除基线不存在的文件；failed 失败，其余文件继续处理 */
  action: 'restored' | 'deleted' | 'failed';
  error?: string;
}

export interface FileChange {
  path: string;
  toolName: string;
  type: 'diff' | 'new';
  additions: number;
  removals: number;
  patch: Hunk[];
  /** 新建文件预览被截断时核心给出的省略提示（如 "... (+122 lines)"），补全成功后不存在 */
  diffText?: string;
  /** 文件已删除（Git 视图 / 会话级列表能识别） */
  deleted?: boolean;
  /** true = patch 是服务端整体重算的轮级总 diff（轮前→轮内最新，替换而非拼接） */
  cumulative?: boolean;
  /**
   * 旧快照兼容：会话级总 diff 已改由 core 查询，「全部」视图不再读这些字段。
   * 历史落盘的快照里可能还有，加载时不能报错，渲染按轮级 patch。
   */
  sessionPatch?: Hunk[];
  sessionType?: 'diff' | 'new';
  sessionDropped?: boolean;
  /** 会话级列表（core getFileChanges）：相对基线的状态；缺省 = 轮次视图（按 patch 渲染） */
  state?: FileChangeState;
  /** 会话级列表：能否做文本比较；非 'ok' 时只展示状态文案、不给增删数字 */
  status?: FileChangeStatus;
  /** 文本增删为零但原始字节变了（编码 / BOM / 换行形式变化） */
  rawChanged?: boolean;
}

export interface ImageAttachmentMeta {
  media_type: string;
  /** 原图在 core 附件目录的绝对路径（input:processing 带来） */
  path?: string;
  /** 完整图片的 dataURL。有 path 时只在内存里，落盘的快照不带；没有 path 的（旧快照、落盘失败）才写进文件 */
  dataUrl?: string;
}

export interface PasteAttachment {
  path: string;
  preview: string;
}

interface BlockBase {
  id: string;
  ts: number;
}

// ==================== 长期目标（/goal） ====================

export type GoalStatus = 'running' | 'paused' | 'completed' | 'blocked';

/** 会话级长期目标，与 core GoalState 同构；状态变化经 goal:update 事件推送 */
export interface GoalState {
  text: string;
  status: GoalStatus;
  round: number;
  maxRounds: number;
  idleRounds: number;
  summary?: string;
  createdAt: number;
  updatedAt: number;
}

/** 与目标相关的用户输入标记（input:received / input:processing 事件携带） */
export interface GoalInputMark {
  action: 'set' | 'update' | 'round';
  round: number;
  maxRounds: number;
}

export type GoalUpdateReason =
  | 'set' | 'updated' | 'round'
  | 'completed' | 'blocked'
  | 'cleared' | 'resumed'
  | 'paused' | 'error' | 'noProgress' | 'maxRounds' | 'mode'
  | 'status';

export interface UserBlock extends BlockBase {
  kind: 'user';
  inputId?: string;
  text: string;
  attachments?: ImageAttachmentMeta[];
  /** 超长粘贴转存的附件文件：path 为绝对路径，preview 为首行起的单行预览（从 input 的粘贴模板解析） */
  pastes?: PasteAttachment[];
  queued?: boolean;
  /** 运行中的轮内注入（core input:processing 的 injected）：输入追加进当前轮的工具结果，不开新轮，气泡归在所在轮的过程里；
   *  在 core 历史里不是独立消息，不能作为回退 / 分支锚点 */
  injected?: boolean;
  /** 前端乐观回显：回车即本地插入，core 的 input:received / input:processing 到达时整体替换（仅存在于前端快照） */
  pending?: boolean;
  /** 乐观回显发送失败且用户已在输入新内容：保留气泡供复制，不覆盖草稿（仅存在于前端快照） */
  failed?: boolean;
  /** 输入来源，缺省 user；cron=定时任务自动发送，goal=长期目标自动续轮（气泡加标签） */
  source?: 'user' | 'cron' | 'goal';
  /** 长期目标标记：/goal <文本>（set / update）与自动续轮（round），气泡据此加标签 */
  goal?: GoalInputMark;
  /** 本轮结束时间（state 回到 idle 时打上），用于展示耗时分隔 */
  doneTs?: number;
}

export interface AssistantBlock extends BlockBase {
  kind: 'assistant';
  agentId: string;
  thinking: string;
  text: string;
  done: boolean;
}

export interface ToolBlock extends BlockBase {
  kind: 'tool';
  agentId: string;
  toolName: string;
  title: string;
  summary?: string;
  content?: any;
  /** run_shell 等流式输出累计 */
  output?: string;
  status: 'running' | 'done' | 'error';
  /** 执行途中被用户中断、以部分/空结果正常结束（status 仍为 done），标题显示「已中断」而非「已运行」 */
  interrupted?: boolean;
  input?: Record<string, any>;
}

export interface PermissionBlock extends BlockBase {
  kind: 'permission';
  agentId: string;
  toolName: string;
  title: string;
  content: any;
  options: Record<string, string>;
  /** 已应答的选项 key；'__interrupted' 表示因中断作废 */
  resolved?: string;
  /** 应答时刻；与 ts 之差即等待用户的时长，耗时展示时扣除 */
  resolvedTs?: number;
}

export interface PickBlock extends BlockBase {
  kind: 'pick';
  agentId: string;
  questions: any[];
  intro?: string;
  estimatedTime?: string;
  resolved?: string | null;
  answered?: boolean;
  /** 应答时刻；与 ts 之差即等待用户的时长，耗时展示时扣除 */
  resolvedTs?: number;
}

export interface PlanExitBlock extends BlockBase {
  kind: 'plan-exit';
  agentId: string;
  planFilePath: string;
  planContent: string;
  options: Record<string, string>;
  resolved?: string;
  /** 应答时刻；与 ts 之差即等待用户的时长，耗时展示时扣除 */
  resolvedTs?: number;
}

export interface TodosBlock extends BlockBase {
  kind: 'todos';
  todos: TodoItem[];
}

export interface AgentBlock extends BlockBase {
  kind: 'agent';
  agentType: string;
  title: string;
  instructions: string;
  /** 是否在后台独立运行（background=true 或已转后台）：主对话中断/转 idle 时不作废其未决权限卡 */
  background?: boolean;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  result?: string;
  blocks: Block[];
}

/** 分支会话中继承历史与新消息之间的来源边界 */
export interface BranchOriginBlock extends BlockBase {
  kind: 'branch-origin';
  sourceSessionId: string;
  sourceTitle: string;
}

export type NoticeType =
  | 'error'
  | 'interrupted'
  | 'hook'
  | 'compact'
  | 'compact-micro'
  | 'plan-implement'
  | 'auto-permission'
  | 'cleared'
  | 'history-expired'
  | 'goal-achieved'
  | 'bg-task'
  | 'info';

export interface NoticeBlock extends BlockBase {
  kind: 'notice';
  level: 'info' | 'warn' | 'error';
  noticeType: NoticeType;
  text: string;
  detail?: string;
  /** 仅 noticeType==='bg-task' 使用：后台任务结束状态，text 为任务摘要 */
  taskStatus?: 'completed' | 'failed' | 'killed';
  /** 仅 noticeType==='plan-implement' 使用：作为轮次开头时的结束时间（state 回到 idle 时打上），用于展示耗时分隔 */
  doneTs?: number;
}

export interface FileChangesBlock extends BlockBase {
  kind: 'file-changes';
  inputId?: string;
  files: FileChange[];
}

/** 定时任务增删卡片（由 create_cron / del_cron 成功结果生成） */
export interface CronBlock extends BlockBase {
  kind: 'cron';
  action: 'create' | 'delete';
  taskId: string;
  /** 任务短标题（删除时可能缺省） */
  title?: string;
  /** 人话计划描述，如「每天 09:00」 */
  schedule?: string;
}

/** 日程页：按目录聚合的定时任务（live=worker 存活，列表含非持久化任务；否则来自持久化文件） */
export interface CronGroup {
  workingDir: string;
  projectId?: string;
  projectName: string;
  live: boolean;
  /** 该目录最近活跃的会话（"打开会话"/定位文件用） */
  latestSessionId?: string;
  tasks: CronTask[];
}

// ==================== 使用统计（与 core UsageStatsData 字段一致） ====================

export interface UsageTokens {
  hit: number;     // 缓存命中的输入 token
  miss: number;    // 未命中缓存的输入 token
  output: number;  // 输出 token
}

export interface UsageModelStat {
  requests: number;
  hitKnown: boolean;   // 服务商是否返回过缓存命中数；false 时 hit 恒为 0，输入不能拆分
  tokens: UsageTokens;
}

export interface UsageToolStat { calls: number; errors: number }
export interface UsageSkillStat { calls: number; lastAt: number }

export interface UsageDayData {
  requests: number;
  tokens: UsageTokens;
  models: Record<string, UsageModelStat>;
  tools: Record<string, UsageToolStat>;
  skills: Record<string, UsageSkillStat>;
  sessions: string[];   // 当天去重后的会话 id
}

export interface UsageStatsData {
  since: string | null;   // 最早记录日期 YYYY-MM-DD；无记录为 null
  updatedAt: number;
  totals: { requests: number; tokens: UsageTokens; sessions: number; days: number };
  days: Record<string, UsageDayData>;   // 近 366 天中有记录的日期
}

/** 定时任务详情（与 core CronTask 字段一致） */
export interface CronTask {
  id: string;
  sessionId?: string;
  schedule: string;
  task: string;
  title?: string;
  repeat: boolean;
  persist: boolean;
  status: boolean;
  /** 持久化任务所在文件（绝对路径，可带 :起始行-结束行） */
  filePath?: string;
  createdAt: number;
  describeCronExpression: string;
  activatedAt: number;
  lastFiredAt?: number;
  nextFireAt: number[];
}

export type Block =
  | UserBlock
  | AssistantBlock
  | ToolBlock
  | PermissionBlock
  | PickBlock
  | PlanExitBlock
  | TodosBlock
  | AgentBlock
  | BranchOriginBlock
  | NoticeBlock
  | FileChangesBlock
  | CronBlock;

// ==================== 会话快照 ====================

/** 后台任务类型（与 sema-core TaskRecord.type 同构） */
export type BgTaskType = 'RunShell' | 'SubAgent' | 'MCPTool';

/** 运行中的后台任务条目（仅服务端/前端内存态，不落盘，由 task:start / task:transfer / task:progress / task:end 维护） */
export interface BgTaskItem {
  taskId: string;
  type: BgTaskType;
  command: string;
  agentType?: string;
  progress?: string;
  startTime: number;
}

export interface SessionSnapshot {
  sessionId: string;
  workingDir: string;
  /** 已应用的最后事件序号 */
  seq: number;
  state: SessionState;
  agentMode: AgentMode;
  permissionLevel: PermissionLevel;
  /** 本次服务运行期内存级主模型（modelName[provider]），不落盘；服务重启后缺省回退全局主模型 */
  mainModel?: string;
  usage?: Usage;
  todos: TodoItem[];
  blocks: Block[];
  /** 当前轮次的文件改动汇总（state 回到 idle 时落成 file-changes 块） */
  turn: { inputId?: string; files: Record<string, FileChange> } | null;
  /** 当前正在流式输出的主代理消息 id */
  streamingId?: string;
  /** 会话是否已由 core 加载了历史 */
  historyLoaded?: boolean;
  /** quickchat 旁路问答记录（/quickchat），与主消息流独立 */
  quickchats?: QuickchatEntry[];
  /** 项目历史输入（倒序，[0] 最新）：session:ready 初始化，本会话新输入随 input:received 前插 */
  inputHistory?: string[];
  /** 用户输入预测（input:predict）：输入框空闲时的 ghost text；undefined 表示无预测 */
  predictedInput?: string;
  /** 长期目标（/goal）：session:ready 回填，goal:update 同步；null / 缺省表示无目标 */
  goal?: GoalState | null;
  /** 当前运行中的后台任务列表（仅本次服务运行期内存态，不落盘） */
  bgTasks?: BgTaskItem[];
  /** 上下文 >= 50% 一次性交接建议条状态（仅项目会话、本次服务运行期内存态，不落盘）：show = 展示中，dismissed = 已提示且已关闭/消耗 */
  handoffBanner?: 'show' | 'dismissed';
  /** 分页信息：只有 GET snapshot 的分页结果带；缺省 = blocks 已是全部（分支返回、预览 mock、旧快照） */
  page?: SnapshotPage;
}

/** 快照分页：hasMore 时用 oldestBlockId 继续向更早的轮次翻页 */
export interface SnapshotPage {
  hasMore: boolean;
  /** 本页首块的 id（翻页游标）；没有更多时缺省 */
  oldestBlockId?: string;
}

/** 审阅面板的一轮文件改动：n 为稳定的轮次号（从会话开头算，翻页不改变） */
export interface ReviewTurn {
  id: string;
  n: number;
  ts: number;
  inputId?: string;
  /** 该轮用户输入首行 */
  summary?: string;
  files: FileChange[];
}

/** quickchat 旁路问答一条记录 */
export interface QuickchatEntry { question: string; content: string; seq: number; ts?: number }

/** 未决交互请求（由快照 blocks 派生） */
export type PendingKind = 'permission' | 'pick' | 'plan-exit';

// ==================== 协议帧 ====================

export interface ReqFrame {
  id: string;
  action: string;
  sessionId?: string;
  payload?: any;
}

export interface ResFrame {
  id: string;
  ok: boolean;
  data?: any;
  error?: string;
}

/** 会话事件帧 */
export interface EventFrame {
  event: string;
  sessionId: string;
  seq: number;
  data: any;
}

/** 进程级 / 服务端合成事件帧（无 sessionId、无 seq）；workingDir=发出事件的 core worker 目录（cron:update 等） */
export interface ProcEventFrame {
  event: string;
  data: any;
  workingDir?: string;
}

export type ServerFrame = ResFrame | EventFrame | ProcEventFrame;
