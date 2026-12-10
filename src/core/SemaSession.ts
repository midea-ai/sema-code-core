import { SemaEngine } from './SemaEngine';
import { CreateSessionOptions } from '../types/session';
import { ForkOptions, ForkPreview, ForkResult, BranchResult } from '../types/fork';
import type { FileChangeItem, FileDiffResult, RevertFileResult } from '../types/fileChange';
import { SessionEventBus, createSessionEventBus } from '../events/EventSystem';
import { generateSessionId } from '../util/session';
import { getStateManager } from '../manager/StateManager';
import { getCheckpointManager } from '../manager/CheckpointManager';
import { getTaskManager } from '../manager/TaskManager';
import { getModelManager } from '../manager/ModelManager';
import { ToolPermissionResponse, PickOptionResponseData, PlanExitResponseData } from '../events/types';
import { TaskListItem } from '../types/task';
import type { AgentMode, PermissionLevel, ModelUpdateData } from '../types';
import type { InputImageAttachment } from '../types/message';
import type { GoalState } from '../types/goal';
import { logInfo } from '../util/log';
import { PersistentShell } from '../util/shell';

/**
 * 会话级 API
 * 由 SemaCore.createSession() 创建并返回，承载单个会话的全部交互能力。
 * 进程级能力（模型/MCP/插件/agents 配置）仍在 SemaCore 上。
 */
export class SemaSession {
  constructor(
    public readonly sessionId: string,
    private readonly engine: SemaEngine,
    private readonly bus: SessionEventBus,
  ) {}

  /**
   * 创建并初始化一个会话：装配事件总线、引擎与会话对象。
   * 初始化失败时自动清理并向上抛出异常，由调用方决定如何处理。
   */
  static async create(opts: CreateSessionOptions = {}): Promise<SemaSession> {
    const sessionId = opts.sessionId || generateSessionId();
    const bus = createSessionEventBus(sessionId);
    const engine = new SemaEngine(sessionId, bus);
    const session = new SemaSession(sessionId, engine, bus);

    try {
      await engine.createSession({
        sessionId: opts.sessionId,
        agentMode: opts.agentMode,
        permissionLevel: opts.permissionLevel,
        mainModel: opts.mainModel,
        quickModel: opts.quickModel,
      });
    } catch (error) {
      session.dispose();
      throw error;
    }

    return session;
  }

  // ==================== 事件接口（仅本会话）====================
  on = <T>(event: string, listener: (data: T) => void) => (this.bus.on(event, listener), this);
  once = <T>(event: string, listener: (data: T) => void) => (this.bus.once(event, listener), this);
  off = <T>(event: string, listener: (data: T) => void) => (this.bus.off(event, listener), this);

  // 权限/交互响应接口
  respondToToolPermission = (response: ToolPermissionResponse) =>
    this.bus.emit('tool:permission:response', response);
  respondToPickOption = (response: PickOptionResponseData) =>
    this.bus.emit('pick:option:response', response);
  respondToPlanExit = (response: PlanExitResponseData) =>
    this.bus.emit('plan:exit:response', response);

  // ==================== 会话交互 ====================
  processUserInput = (input: string, originalInput?: string, attachments?: InputImageAttachment[]): void =>
    this.engine.processUserInput(input, originalInput, false, attachments);
  interrupt = (): void => this.engine.interruptSession();

  // ==================== 会话级配置 ====================
  updateAgentMode = (mode: AgentMode): void => this.engine.updateAgentMode(mode);
  updatePermissionLevel = (level: PermissionLevel): void => this.engine.updatePermissionLevel(level);
  switchModel = async (modelName: string): Promise<ModelUpdateData> => getModelManager().switchSessionModel(this.sessionId, modelName);
  getModelData = (): Promise<ModelUpdateData> => getModelManager().getModelData(this.sessionId);
  // ==================== 长期目标（/goal） ====================
  // 设定目标走用户输入 /goal <文本>；以下接口不进输入队列、立即生效，状态变化经 goal:update 事件推送
  getGoal = (): GoalState | null => getStateManager().session(this.sessionId).getGoal();
  updateGoal = (text: string): GoalState | null => this.engine.updateGoal(text);
  pauseGoal = (): GoalState | null => this.engine.pauseGoal();
  clearGoal = (): void => this.engine.clearGoal();
  resumeGoal = (): GoalState | null => this.engine.resumeGoal();

  // ==================== 会话 Fork / 撤销 ====================
  getForkPreview = (messageUuid: string): ForkPreview => getCheckpointManager().preview(this.sessionId, messageUuid);
  fork = (messageUuid: string, options?: ForkOptions): Promise<ForkResult> => this.engine.rewind(messageUuid, options);
  branch = (beforeMessageUuid?: string): Promise<BranchResult> => this.engine.branchToNewChat(beforeMessageUuid);

  // ==================== 文件变更（会话基线 diff）====================
  getFileChanges = (): Promise<FileChangeItem[]> => getCheckpointManager().getFileChanges(this.sessionId);
  getFileDiff = (filePath: string): Promise<FileDiffResult> => getCheckpointManager().getFileDiff(this.sessionId, filePath);
  revertFileChanges = (filePaths?: string[]): Promise<RevertFileResult[]> =>
    getCheckpointManager().revertFileChanges(this.sessionId, filePaths);

  // ==================== 后台任务（仅本会话）====================
  getTaskList = (): TaskListItem[] => getTaskManager().getTaskList(this.sessionId);
  getTaskOutput = (taskId: string): string => getTaskManager().getTaskOutput(taskId);
  watchTask = (taskId: string, onDelta: (delta: string) => void): () => void =>
    getTaskManager().watchTask(taskId, onDelta);
  stopTask = (taskId: string): boolean => getTaskManager().stopTask(taskId);
  stopAllTasks = (): number => getTaskManager().stopAllTasks(this.sessionId);
  transferAgentToBackground = (taskId: string): boolean => getTaskManager().transferToBackground(taskId);
  transferAllForegroundAgents = (): string[] => getTaskManager().transferAllForeground(this.sessionId);

  /**
   * 关闭会话（会话级 dispose，不触碰全局单例）
   */
  dispose = (): void => {
    logInfo(`关闭会话: ${this.sessionId}`);
    try {
      this.engine.dispose();
    } finally {
      try { getTaskManager().disposeSession(this.sessionId); } catch { /* ignore */ }
      try { PersistentShell.disposeSession(this.sessionId); } catch { /* ignore */ }
      getStateManager().removeSession(this.sessionId);
      getModelManager().clearSessionModelOverride(this.sessionId);
      getCheckpointManager().forgetSession(this.sessionId);
      this.bus.dispose();
    }
  };
}
