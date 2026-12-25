/**
 * 协议常量：会话事件清单 / action 表。
 * 事件名与 sema-core/event 一一对应，服务端按清单逐个 session.on 转发。
 */

export const SESSION_EVENTS = [
  'session:ready', 'session:error', 'session:interrupted', 'session:cleared',
  'state:update',
  'input:received', 'input:processing', 'input:predict', 'input:retracted',
  'message:text:chunk', 'message:thinking:chunk', 'message:complete',
  'tool:permission:request', 'tool:permission:auto',
  'tool:execution:complete', 'tool:execution:chunk', 'tool:execution:error',
  'task:agent:start', 'task:agent:end', 'task:start', 'task:end', 'task:transfer', 'task:progress',
  'todos:update', 'topic:update',
  'pick:option:request', 'plan:exit:request', 'plan:implement',
  'compact:exec', 'compact:micro',
  'conversation:usage', 'file:reference',
  'permissionLevel:update', 'model:update', 'quickchat:response',
  'hook:notice', 'goal:update',
] as const;

export const PROCESS_EVENTS = ['cron:update', 'mcp:server:status'] as const;

/** 服务端合成事件（进程级帧，无 sessionId） */
export const SERVER_EVENTS = {
  registryUpdate: 'registry:update',
  modelUpdate: 'model:update',
  settingsUpdate: 'settings:update',
  /** 会话事件缓冲不足，前端需重新拉快照 */
  sessionResync: 'session:resync',
  /** 存活会话列表变化（worker 拉起/退出/会话回收） */
  livenessUpdate: 'liveness:update',
  /** 会话状态摘要变化（处理中 / 未决交互数）：快照已释放或页面在后台时，侧栏圆点仍要准 */
  statusUpdate: 'session:status',
  /** /handoff 交接轮完成并已创建新会话发送开场提示词 */
  handoffCreated: 'handoff:created',
  /** macOS 内置语音输入（仅推给发起听写的 WS 连接，附带 scopeKey 与 runId） */
  voiceState: 'voice:state',
  voicePartial: 'voice:partial',
  voiceLevel: 'voice:level',
  voiceFinal: 'voice:final',
  voiceError: 'voice:error',
} as const;

/** 进程级（core.*）action：直接映射 SemaCore 同名方法 */
export const CORE_ACTIONS = [
  'core.getModelData',
  'core.switchModel',
  'core.addModel',
  'core.delModel',
  'core.getModelProfile',
  'core.applyTaskModel',
  'core.addImageModel',
  'core.delImageModel',
  'core.switchImageModel',
  'core.getImageModelProfile',
  'core.testApiConnection',
  'core.fetchAvailableModels',
  'core.getToolInfos',
  'core.getModelAdapter',
  'core.getCommandsInfo',
] as const;

/** 项目级（project.*）action：按 projectId 路由到项目目录的 worker（草稿页预热 / 项目级清单）；
 * draft.warm：未选项目的草稿页预热独立会话备用 worker，首条消息免冷启动；
 * project.getExtensionsInfo / toggleSkill / toggleMcp / toggleHook：右栏「扩展」标签在项目草稿页的变体（面板按 projectId 开），与 session.* 同义 */
export const PROJECT_ACTIONS = [
  'project.warm',
  'project.getCommandsInfo',
  'project.getExtensionsInfo',
  'project.toggleSkill',
  'project.toggleMcp',
  'project.toggleHook',
  'project.updateMcpUseTools',
  'draft.warm',
] as const;

/** 会话级（session.*）action：映射 SemaSession 同名方法 */
export const SESSION_ACTIONS = [
  'session.subscribe',
  'session.unsubscribe',
  'session.warm',
  'session.processUserInput',
  'session.interrupt',
  'session.respondToToolPermission',
  'session.respondToPickOption',
  'session.respondToPlanExit',
  'session.updateAgentMode',
  'session.updatePermissionLevel',
  'session.switchModel',
  'session.getModelData',
  'session.getForkPreview',
  'session.fork',
  // 会话基线 diff（「全部」审阅视图）：文件清单 / 单文件 diff / 放弃修改
  'session.getFileChanges',
  'session.getFileDiff',
  'session.revertFileChanges',
  'session.getCommandsInfo',
  'session.getCronTasks',
  'session.getMemoryInfo',
  // 右栏「扩展」标签：该会话目录 core 生效的规则 / 记忆 / 技能 / MCP / Hooks 汇总，技能、MCP 与 Hooks 可启停
  'session.getExtensionsInfo',
  'session.toggleSkill',
  'session.toggleMcp',
  'session.toggleHook',
  'session.updateMcpUseTools',
  'session.deleteCronTask',
  'session.enableCronTask',
  'session.disableCronTask',
  // 后台任务：列表 / 输出快照 / 停止单个 / 全部停止
  'session.getTaskList',
  'session.getTaskOutput',
  'session.stopTask',
  'session.stopAllTasks',
  // 长期目标：设定走 /goal <文本> 输入，以下不排队、立即生效
  'session.getGoal',
  'session.updateGoal',
  'session.pauseGoal',
  'session.clearGoal',
  'session.resumeGoal',
  // 上下文 >= 50% 交接建议条关闭/消耗
  'session.dismissHandoffBanner',
] as const;

/** macOS 内置语音输入 action（进程级单例，按 WS 连接与 scopeKey/runId 归属） */
export const VOICE_ACTIONS = [
  'voice.start',
  'voice.stop',
  'voice.cancel',
] as const;

/** WS 可调用的 action（即 ws/handler 白名单）：前端 wsClient.request 以此约束，漏加白名单编译期即报错 */
export type WsAction = typeof CORE_ACTIONS[number] | typeof PROJECT_ACTIONS[number] | typeof SESSION_ACTIONS[number] | typeof VOICE_ACTIONS[number];

export const MAIN_AGENT_ID = 'main';

/** 编辑类工具：其执行结果汇入"文件改动卡片" */
export const FILE_EDIT_TOOLS = new Set(['write_file', 'patch_file', 'edit_notebook']);
export const SHELL_TOOL = 'run_shell';
/** 定时任务增删工具：成功结果落成"定时任务卡片"（list_crons 只读，保留普通工具行） */
export const CRON_TOOLS = new Set(['create_cron', 'del_cron']);
