import type { TodoItem } from '../types/todoTask';
import type { PermissionLevel } from '../types';
import type { InputImageAttachment, InputSource } from '../types/message';
import type { HookSource } from '../types/hook';
import type { GoalInputMark } from '../types/goal';

export type { InputSource } from '../types/message';

// Sema-Core 事件系统类型定义

// ==================== 事件总线核心类型 ====================

/**
 * 事件监听器函数类型
 * @template T 事件数据类型
 */
export interface EventListener<T = any> {
  (data: T): void;
}

/**
 * 事件总线接口定义
 * 提供事件的发布/订阅功能，实现核心与UI/业务逻辑的解耦
 */
export interface EventBusInterface {
  /** 触发指定事件，sessionId 为路由元数据 */
  emit<T>(event: string, data: T, sessionId?: string | null): boolean;
  /** 监听指定事件，sessionId 限定只接收该会话的事件 */
  on<T>(event: string, listener: EventListener<T>, sessionId?: string | null): this;
  /** 取消监听指定事件 */
  off<T>(event: string, listener: EventListener<T>): this;
  /** 一次性监听指定事件 */
  once<T>(event: string, listener: EventListener<T>, sessionId?: string | null): this;
  /** 移除指定事件的所有监听器，如不指定事件则移除所有 */
  removeAllListeners(event?: string): this;
  /** 检查指定事件是否有监听器 */
  hasListeners(event: string): boolean;
  /** 获取指定事件的监听器数量 */
  listenerCount(event: string): number;
  /** 获取所有已注册的事件名称 */
  eventNames(): string[];
}

// ==================== 会话生命周期事件 ====================

/**
 * 会话准备就绪事件数据
 * 事件: `session:ready`
 */
export interface SessionReadyData {
  pid: number;                  // Core进程ID
  workingDir: string;           // 工作目录路径
  sessionId: string;            // 会话唯一标识
  historyLoaded: boolean;       // 是否加载了历史记录
  usage: Usage;                 // token使用情况
  projectInputHistory: string[]; // 项目历史输入记录
  todos: TodoItem[];            // 待办事项列表
  readFileTimestamps: Record<string, number>;  // 文件读取时间戳
}

/**
 * 会话被中断事件数据
 * 事件: `session:interrupted`
 */
export interface SessionInterruptedData {
  agentId: string;              // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  content: string;              // 中断原因描述，如 "Process cancelled by user"
}

/**
 * 会话错误事件数据
 * 事件: `session:error`
 */
export interface SessionErrorData {
  /** 错误类型 */
  type: 'api_error' | 'fatal_error' | 'context_length_exceeded' | 'model_error' | 'compact_error';
  /** 错误详情 */
  error: {
    /** 错误代码 */
    code: string;
    /** 错误描述信息 */
    message: string;
    /** 错误详细信息（可选）：只放文本（原始错误文本 / 原因码），不放原始错误对象 */
    details?: { error?: string; reason?: string };
  };
}

/**
 * 会话被清空事件数据
 * 事件: `session:cleared`
 */
export interface SessionClearedData {
  sessionId: string | null;     // 被清空的会话ID，为null表示当前会话
}

// ==================== 状态管理事件 ====================

/**
 * 会话状态类型定义
 * 用于表示Core内部的处理状态
 */
export type AppSessionState =
  | 'idle'                // 空闲状态，等待用户输入 → 显示"发送"按钮
  | 'processing'          // AI处理中 → 显示"中断"按钮

/**
 * 状态更新事件数据
 * 事件: `state:update`
 */
export interface StateUpdateData {
  state: AppSessionState;    // 当前状态
}

// ==================== 用户输入事件 ====================

/**
 * 用户输入已接收事件数据
 * 事件: `input:received`
 * 说明: processUserInput 收到用户输入时触发，无论是立即处理还是入队等待
 */
export interface InputReceivedData {
  inputId: string;            // 输入唯一标识，用于区分相同内容的不同输入
  input: string;              // 处理后的输入内容
  originalInput?: string;     // 原始输入内容
  queued: boolean;            // 是否入队等待（true 表示当前正在处理中，输入已入队）
  queueLength: number;        // 当前队列长度（入队后的长度）
  source?: InputSource;       // 输入来源，缺省 'user'；非 user 来源（如 'cron'）由系统自动发送，UI 按用户输入渲染并加来源标签
  attachments?: InputImageAttachment[]; // 仅 queued 时携带：原始图片附件（未规范化），供排队气泡回显缩略图；立即处理的输入由 input:processing 回吐
  goal?: GoalInputMark;       // 长期目标标记：/goal <文本>（set / update，按接收时状态判）与自动续轮（round）；以 input:processing 为准
}

/**
 * 用户输入开始处理事件数据
 * 事件: `input:processing`
 * 说明: 真正开始处理用户输入时触发：新一轮由 processQuery 发出，运行中的轮内注入由注入路径发出（带 injected）
 */
export interface InputProcessingData {
  inputId: string;            // 输入唯一标识，与 input:received 中的 inputId 对应
  input: string;              // 正在处理的输入内容
  originalInput?: string;     // 原始输入内容
  attachments?: InputImageAttachment[]; // 该输入规范化后的图片附件（已过滤非法类型、已压缩），用于气泡回显；每项带 path（原图落盘路径），宿主存档可只留 path
  source?: InputSource;       // 输入来源，缺省 'user'；非 user 来源（如 'cron'）由系统自动发送，UI 按用户输入渲染并加来源标签
  goal?: GoalInputMark;       // 长期目标标记：set / update / round，UI 据此给气泡打标
  injected?: boolean;         // 仅轮内注入时为 true：输入追加进当前轮的工具结果、不开新轮，在历史里不是独立消息，inputId 不能作为 fork / branch 锚点
}

/**
 * 用户输入已撤销事件数据
 * 事件: `input:retracted`
 * 说明: enableInputRetract 开启时，用户在模型产出正文前主动中断，本条输入当作没发生：
 * 历史里不留这条输入与中断提示。与 `session:interrupted` 互斥，一次中断只发其一。
 * 有排队输入时紧接着开始处理下一批，不会先转 idle。
 */
export interface InputRetractedData {
  inputId: string;            // 被撤销输入的标识，与 input:received / input:processing 中的 inputId 对应
  input: string;              // 提交时的完整输入内容
  originalInput?: string;     // 提交时的原始输入内容
}

// ==================== AI消息事件 ====================

/**
 * 思考内容流式输出片段事件数据
 * 事件: `message:thinking:chunk`
 */
export interface ThinkingChunkData {
  id: string;      // 消息唯一ID，对应 Anthropic Message 的 id
  delta: string;
}

/**
 * 文本内容流式输出片段事件数据
 * 事件: `message:text:chunk`
 */
export interface TextChunkData {
  id: string;      // 消息唯一ID，对应 Anthropic Message 的 id
  delta: string;
}

/**
 * 消息完成事件数据
 * 事件: `message:complete`
 */
export interface MessageCompleteData {
  id: string;             // 消息唯一ID，对应 Anthropic Message 的 id
  agentId: string;        // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  reasoning: string;      // 推理过程内容（如果有）
  content: string;        // 完整的回复内容
  hasToolCalls: boolean;  // 是否包含工具调用
  /** 工具调用列表（hasToolCalls为true时存在） */
  toolCalls?: Array<{
    name: string;                  // 工具名称
  }>;
}

// ==================== 工具相关事件 ====================

/**
 * 工具权限请求事件数据
 * 事件: `tool:permission:request`
 */
export interface ToolPermissionRequestData {
  agentId: string;       // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  toolId: string;        // 工具调用唯一ID（对应 Anthropic ToolUseBlock 的 id），用于精确匹配响应
  toolName: string;                  // 工具名称
  title: string;                     // 工具执行标题。文件类工具为路径：项目内相对工作目录、项目外绝对路径（见 util/file getDisplayPath），不含 `../`
  content: string | Record<string, any>;  // 权限说明文字（字符串或JSON对象）
  options: Record<string, string>;   // 可选操作字典
}

/**
 * 工具执行完成事件数据
 * 事件: `tool:execution:complete`
 */
export interface ToolExecutionCompleteData {
  agentId: string;       // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  toolId: string;        // 工具调用唯一ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string;      // 工具名称
  title: string;         // 工具执行标题。文件类工具为路径：项目内相对工作目录、项目外绝对路径，不含 `../`（view_file 可带 `:起始-结束` 行号后缀）
  summary: string;       // 工具执行摘要
  content: string | Record<string, any>;  // 工具执行结果内容（字符串或JSON对象）
  interrupted?: boolean; // 工具在执行途中被用户中断、以部分/空结果正常结束（supportsInterrupt 的工具）
}


/**
 * 工具执行中间态事件数据
 * 事件: `tool:execution:chunk`
 * 说明: 命令执行期间，工具结果的中间态（结构与 ToolExecutionCompleteData 相同， content只传delta）
 */
export type ToolExecutionChunkData = ToolExecutionCompleteData

/**
 * 工具执行错误事件数据
 * 事件: `tool:execution:error`
 */
export interface ToolExecutionErrorData {
  agentId: string;       // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  toolId?: string;       // 工具调用唯一ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string;      // 工具名称
  title: string;         // 工具标题
  content: string;       // 工具错误内容
  input?: Record<string, any>;  // 工具调用参数
}

/**
 * 工具权限响应数据类型
 * 用于向Core返回用户的权限选择
 */
export interface ToolPermissionResponse {
  toolId: string;        // 工具调用唯一ID，与请求中的 toolId 对应，用于精确匹配
  toolName: string;      // 工具名称
  selected: string;      // 用户选择的操作标识，如 'agree' | 'allow' | 'refuse' 或其他自定义选项
}

/**
 * 工具权限「模型自动放行」事件数据
 * 事件: `tool:permission:auto`
 * 说明: AutoRun 档位下，工具动作经快速模型判定为 safe 而自动放行时触发。
 *       仅「模型判断放行」才触发；只读白名单、项目内文件、Skill 等确定性放行不触发。
 *       UI 可据此提示"已由模型安全判断自动放行"。
 */
export interface ToolPermissionAutoData {
  agentId: string;       // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  toolId: string;        // 工具调用唯一ID（对应 Anthropic ToolUseBlock 的 id）
  toolName: string;      // 工具名称
  content: string;       // 一句简短的文字说明（UI 展示），如"已由模型安全判断自动放行"
}

// ==================== 待办事项相关类型 ====================

export type { TodoItem } from '../types/todoTask';

/**
 * 待办事项更新事件数据
 * 事件: `todos:update`
 * 说明: Task工具执行后触发，todos状态发生变化
 */
export type TodosUpdateData = TodoItem[];

// ==================== 权限档位事件 ====================

/**
 * 权限自由度档位更新事件数据
 * 事件: `permissionLevel:update`
 */
export interface PermissionLevelUpdateData {
  level: PermissionLevel;    // 当前权限档位：Ask | AutoEdit | AutoRun | Bypass
}

// ==================== 主题相关事件 ====================

/**
 * 主题更新事件数据
 * 事件: `topic:update`
 */
export interface TopicUpdateData {
  isNewTopic: boolean;  // 是否为新话题，false表示null（无新话题）
  title: string;        // 标题内容
}

// ==================== 使用统计相关类型 ====================

/**
 * Token使用情况类型定义
 */
export interface Usage {
  useTokens: number;    // 当前会话已使用的token数
  maxTokens: number;    // 模型最大token限制
  promptTokens: number; // 提示词使用的token数
  cacheReadTokens?: number;  // 最近一次请求命中缓存的输入 token 数；缺失表示服务商未返回
  cacheWriteTokens?: number; // 最近一次请求写入缓存的 token 数（仅 Anthropic 格式有）；缺失表示服务商未返回
}

/**
 * 对话使用统计事件数据
 * 事件: `conversation:usage`
 * 说明: 每次AI响应完成后触发，用于统计token使用情况
 */
export interface ConversationUsageData {
  usage: Usage;         // token使用情况
}

/**
 * 压缩执行统计数据
 * 事件: `compact:exec`
 * 用于记录上下文压缩的相关统计信息
 */
export interface CompactExecData {
  errMsg?: string
  mode?: 'summary' | 'truncated' | 'failed'
  reason?: string
  tokenBefore: number;   // 压缩前输入token数
  tokenCompact: number;  // 压缩后输入token数
  compactRate: number;   // 压缩率，如0.235表示压缩到23.5%
}

/**
 * Micro 压缩统计数据
 * 事件: `compact:micro`
 * 说明: 达到压缩阈值时，先把模型已消费过的旧工具结果替换为占位符（本地操作，不调模型、不删消息）。
 * 注意: 与 `compact:exec` 不同，本事件不代表历史被摘要替换，下游 UI 不应据此隐藏 transcript。
 */
export interface CompactMicroData {
  clearedCount: number;          // 本次清理的 tool_result 块数
  estimatedSavedTokens: number;  // 估算释放的 token 数
  estimatedTokenAfter: number;   // 清理后预估上下文占用（清理前估算占用 − 估算节省，下限 0；口径与自动压缩判断一致：上次 usage 的 input + output + 其后新增消息估算）
  skippedFullCompact: boolean;   // 清理后是否足以跳过全量摘要
}

/**
 * 文件引用事件数据
 * 事件: `file:reference`
 */
export interface FileReferenceData {
  references: Array<{
    type: 'file' | 'dir';
    name: string;
    content: string;
  }>;
}

// ==================== 问答交互事件 ====================

/**
 * 问答题型联合类型
 *
 * - radio    : 单选（2–5 项）
 * - checkbox : 多选（2–7 项），可设 maxSelections 限制最多选择数
 * - select   : 下拉单选（6–10 项）
 * - text     : 单行文本输入
 * - textarea : 多行文本输入
 */
export type PickOptionQuestion =
  | {
      type: 'radio';
      id: string;
      label: string;
      required?: boolean;
      options: string[];
    }
  | {
      type: 'checkbox';
      id: string;
      label: string;
      required?: boolean;
      options: string[];
      maxSelections?: number;
    }
  | {
      type: 'select';
      id: string;
      label: string;
      required?: boolean;
      options: string[];
    }
  | {
      type: 'text';
      id: string;
      label: string;
      required?: boolean;
      placeholder?: string;
    }
  | {
      type: 'textarea';
      id: string;
      label: string;
      required?: boolean;
      placeholder?: string;
    };

/**
 * 问答请求事件数据
 * 事件: `pick:option:request`
 */
export interface PickOptionRequestData {
  agentId: string;                 // 代理ID（主代理为 MAIN_AGENT_ID，子代理为 taskId）
  questions: PickOptionQuestion[]; // 问题列表（1–7 个）
  estimatedTime?: string;          // 时间引导（UI 渲染，如 "30 秒"）
  intro?: string;                  // 流程引导（UI 渲染，一句话说明回答后会发生什么）
}

/**
 * 问答响应事件数据
 * 事件: `pick:option:response`
 *
 * answers 由前端预格式化为纯文本，例如：
 *   - 视觉气质: 极简高级 / Apple 风格
 *   - 大概多少页面？: (skipped)
 *
 * answers 为 null 表示用户取消整个表单（未提交）。
 */
export interface PickOptionResponseData {
  agentId: string;
  answers: string | null;
}

// ==================== Plan模式相关事件 ====================

/**
 * 退出Plan模式权限请求事件数据
 * 事件: `plan:exit:request`
 */
export interface PlanExitRequestData {
  agentId: string;          // 代理ID
  planFilePath: string;     // 计划文件相对路径
  planContent: string;      // 计划文件内容
  options: {                        // 按钮文案按核心配置 lang 输出（zh/en）
    startEditing: string;           // 如 "直接开始编码" / "Start coding now"
    clearContextAndStart: string;   // 如 "重置上下文后开始编码" / "Reset context and start coding"
  };
}

/**
 * 退出Plan模式权限响应事件数据
 * 事件: `plan:exit:response`
 */
export interface PlanExitResponseData {
  agentId: string;          // 代理ID
  selected: 'startEditing' | 'clearContextAndStart';  // 用户选择的操作
}

/**
 * 计划实施事件数据
 * 事件: `plan:implement`
 * 说明: 仅当用户选择"清理上下文，并开始代码编辑"时触发
 */
export interface PlanImplementData {
  planFilePath: string;     // 计划文件相对路径
  planContent: string;      // 计划文件.md的内容
}

// ==================== 子代理相关事件 ====================

/**
 * 子代理开始事件数据
 * 事件: `task:agent:start`
 */
export interface TaskAgentStartData {
  taskId: string;           // 子代理任务唯一标识
  agent_type: string;       // 代理类型
  title: string;            // 任务标题
  instructions: string;     // 任务指令
  background: boolean; // 是否后台运行
}

/**
 * 子代理结束事件数据
 * 事件: `task:agent:end`
 */
export interface TaskAgentEndData {
  taskId: string;           // 子代理任务唯一标识
  status: 'completed' | 'failed' | 'interrupted';  // 执行状态
  content: string;          // 结果描述，如 'Interrupted' 或 'Done(12 tools use · 12.1k tokens · 2m 14s)'
}


// ==================== 后台任务相关事件 ====================

/** 后台任务状态 */
export type CronTaskStatus = 'running' | 'completed' | 'failed' | 'killed';

/**
 * 后台任务启动事件数据
 * 事件: `task:start`
 */
export interface TaskStartData {
  taskId: string;
  pid?: number;
  command: string;
  filepath: string;
  status: CronTaskStatus;
  type: 'RunShell' | 'SubAgent' | 'MCPTool';
  agentType?: string;           // SubAgent任务专用：代理类型（对应 agent_type）
  progress?: string;            // MCPTool任务专用：转后台前已收到的最新进度文案
}

/**
 * 后台任务进度更新事件数据（覆盖式语义，后一条替换前一条）
 * 事件: `task:progress`
 */
export interface TaskProgressData {
  taskId: string;
  progress: string;             // 最新一条进度文案
  current?: number;             // 可选：原始 progress 数值
  total?: number;               // 可选：原始 total 数值
}

/**
 * 后台任务结束事件数据
 * 事件: `task:end`
 */
export interface TaskEndData {
  taskId: string;
  status: 'completed' | 'failed' | 'killed';
  summary: string;
}

/**
 * 前台任务转后台事件数据
 * 事件: `task:transfer`
 * 说明: 前台 Agent 通过 transferToBackground() 转为后台运行时触发
 * 数据格式与 TaskStartData 一致，便于UI层统一处理
 */
export type TaskTransferData = TaskStartData

// ==================== quickchat 旁路问答事件 ====================

/**
 * quickchat 旁路回答事件数据
 * 事件: `quickchat:response`
 * 说明: 用户通过 /quickchat 命令发起的旁路问题，不影响主对话状态
 */
export interface quickchatResponseData {
  question: string;   // 用户问题
  content: string;    // 回答内容
}

// ==================== 用户输入预测事件 ====================

/**
 * 用户输入预测结果事件数据
 * 事件: `input:predict`
 * 说明: enableInputPrediction 开启时，一轮回复自然结束后由 quick 模型预测用户下一句输入。
 * prediction 为空串表示"预计用户不会回复"，UI 应清空/不展示提示。
 */
export interface InputPredictData {
  prediction: string;
}

// ==================== 定时任务相关事件 ====================

/**
 * 定时任务更新事件
 * 事件: `cron:update`
 * 说明: 定时任务列表发生变化时触发，UI层收到后重新加载任务列表
 */
export interface CronUpdateData {}

// ==================== 长期目标相关事件 ====================

import type { GoalState } from '../types/goal';

/**
 * 长期目标状态更新事件
 * 事件: `goal:update`
 * 说明: /goal <文本> 输入、会话级接口（updateGoal / pauseGoal / clearGoal / resumeGoal）、complete_goal 工具、轮末续轮/暂停时触发。
 * - set/updated/round：设定 / 更新文本 / 自动续轮
 * - completed/blocked：模型经 complete_goal 自报
 * - cleared/resumed：接口触发（cleared 时 goal 为 null）
 * - paused：用户主动暂停、中断或权限拒绝；error/noProgress/maxRounds/mode：系统置 paused 的各自原因（goal.status 均为 paused）
 * - status：裸 /goal 的回显，非状态变化，宿主只弹提示不改卡片
 */
export interface GoalUpdateData {
  goal: GoalState | null;
  reason: 'set' | 'updated' | 'round'
        | 'completed' | 'blocked'
        | 'cleared' | 'resumed'
        | 'paused' | 'error' | 'noProgress' | 'maxRounds' | 'mode'
        | 'status';
}

// ==================== mcp状态相关事件 ====================

import type { MCPServerInfo } from '../types/mcp';

/**
 * mcp状态变更事件数据
 * 事件: `mcp:server:status`
 * 说明: 所有条目的 config 都不带 env / headers，要看配置走查询接口
 */
export type MCPServerStatusData = MCPServerInfo;

// ==================== Hook 相关事件 ====================

/**
 * hook 提示事件
 * 事件: `hook:notice`
 * 说明: hook 的 systemMessage 展示通道，兼作告警通道（hook 超时被终止、配置 warning、
 * 输入被 UserPromptSubmit hook 拦截）。展示给用户，不进模型上下文。
 */
export interface HookNoticeData {
  kind: 'systemMessage' | 'warning' | 'blocked';
  hookEvent?: string;         // 关联的 hook 事件名（SessionStart / PreToolUse / …）
  message: string;            // 展示文本
  command?: string;           // 关联的 hook 命令（warning / systemMessage 时提供）
  source?: HookSource;
  pluginName?: string;        // 仅 source === 'plugin'：所属插件名
}

// ==================== 进程级事件白名单 ====================

/**
 * 进程级事件名
 * 这些事件描述全局资源状态变化，与具体会话无关，应通过 SemaCore.on 订阅。
 * 新增进程级事件时同步往这里补充。
 */
export type ProcessEvent = 'cron:update' | 'mcp:server:status';
