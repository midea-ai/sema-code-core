import { SemaCoreConfig, ModelConfig, TaskConfig, FetchModelsParams, FetchModelsResult, ApiTestParams, ApiTestResult, ModelUpdateData, UpdatableCoreConfigKeys, UpdatableCoreConfig } from '../types';
import { ToolInfo } from '../types/index';
import { ModelProfile } from '../types/model';
import { ImageModelConfig, ImageModelProfile } from '../types/imageModel';
import { fetchModels, testApiConnection } from '../services/api/apiUtil';
import { getPluginsManager } from '../services/plugins/pluginsManager';
import { PluginScopeKind, MarketplacePluginsInfo } from '../types/plugin';
import { getAgentsManager } from '../services/agents/agentsManager';
import { AgentConfig } from '../types/agent';
import { getSkillsManager } from '../services/skills/skillsManager';
import { SkillConfig } from '../types/skill';
import { getCommandsManager } from '../services/commands/commandsManager';
import { CommandConfig } from '../types/command';
import { getMCPManager } from '../services/mcp/MCPManager';
import { MCPServerConfig, MCPServerInfo } from '../types/mcp';
import { getMemoryManager } from '../services/memory/memManager';
import { MemoryConfig } from '../types/memory';
import { getRuleManager } from '../services/rules/rulesManager';
import { RuleConfig } from '../types/rule';
import { getHooksManager } from '../services/hooks/hooksManager';
import { HookConfig, HooksInfo } from '../types/hook';
import { getDesignManager } from '../services/design/designManager';
import { DesignSkillInfo, DesignSystemInfo } from '../types/design';
import { getTaskManager } from '../manager/TaskManager';
import { getCronManager } from '../manager/CronManager';
import { CronTask } from '../types/cron';
import { getUsageStatsManager, UsageStatsData } from '../manager/UsageStatsManager';
import { CreateSessionOptions, CreateSessionResult } from '../types/session';
import { getSessionPool } from './SessionPool';
import { getConfManager } from '../manager/ConfManager';
import { getModelManager } from '../manager/ModelManager';
import { getAllBuiltinToolInfos } from '../tools/base/tools';
import { inferAdapter } from '../util/adapter';
import { closeAllHistories, deleteProjectHistory, deleteSessionHistory } from '../util/history';
import { getEventBus } from '../events/EventSystem';
import { ProcessEvent } from '../events/types';
import { logInfo } from '../util/log';
import { flushLinesSync } from '../util/lineWriter';
import { getShellRuntimeInfoAsync, PersistentShell } from '../util/shell';
import { getSemaRootDir as resolveSemaRootDir } from '../util/savePath';
import { maskForLog } from '../conf/hostConfig';
import { errorCodeOf } from '../util/errors';

/**
 * Sema 核心 API 类（进程级）
 * 管理会话池与全局配置；会话级交互见 SemaSession。
 */
export class SemaCore {
  private configPromise: Promise<void> | null = null;
  /** 本 Core 注册的进程级事件监听器，dispose 时统一摘除 */
  private procListeners: Array<{ event: ProcessEvent; fn: Function }> = [];

  constructor(config?: SemaCoreConfig) {
    // 宿主配置校验不通过在这里同步抛 SemaError(CONFIG_INVALID)，构造直接失败
    this.configPromise = getConfManager().setCoreConfig(config || {});

    this.configPromise = this.configPromise.then(async () => {
      // 触发单例初始化，后台加载 市场插件信息、memory 信息、rule 信息
      // skills/mcp/hooks 等依赖插件信息的管理器由插件扫描完成后级联拉起，此处不显式初始化
      getPluginsManager();
      getMemoryManager();
      getRuleManager();
      // Windows：shell 探测要起 bash/wsl/PowerShell 子进程，首次动辄数秒，这里提前后台开跑，建会话取 env 时多半已就绪；
      // 结果持久化到 ~/.sema/cache/shell.json，后续进程直接复用。失败不影响初始化（取 env 时会再走一次正式路径）
      if (process.platform === 'win32') void getShellRuntimeInfoAsync();
      // 使用统计：usageProduct 未配置时 init 直接返回，不做任何采集
      // 从生效配置取而不是构造入参：usageProduct 可能写在 configFile 里
      getUsageStatsManager().init(getConfManager().getCoreConfig()?.usageProduct);
    });
    // 异步初始化失败（如 workingDir 无效）由 createSession 返回；这里先标记为已处理，
    // 宿主构造后不马上建会话时不会触发未处理的 Promise 拒绝
    this.configPromise.catch(() => {});
    // 密钥、apiKey、MCP 凭证、内联正文不进日志
    logInfo(`初始化SemaCore: ${JSON.stringify(maskForLog(config), null, 2)}`)
  }

  // ==================== 会话池（实现见 SessionPool）====================
  createSession = async (opts: CreateSessionOptions = {}): Promise<CreateSessionResult> => {
    if (this.configPromise) {
      try {
        await this.configPromise;
        this.configPromise = null;
      } catch (e) {
        // 配置初始化失败（如 workingDir 无效）：返回明确错误而非抛异常。
        // 失败后保留 configPromise，之后每次建会话都返回同一个错误，不会带着没生效的配置建出会话
        return { ok: false, error: e instanceof Error ? e.message : String(e), code: errorCodeOf(e) };
      }
    }
    return getSessionPool().createSession(opts);
  };

  getSession = (sessionId: string) => getSessionPool().getSession(sessionId);
  listSessions = (): string[] => getSessionPool().listSessions();
  setActiveSession = (sessionId: string): boolean => getSessionPool().setActiveSession(sessionId);
  closeSession = (sessionId: string): boolean => getSessionPool().closeSession(sessionId);

  // ==================== 进程级事件（MCP / Cron 等全局事件）====================
  /**
   * 订阅进程级事件（如 `cron:update` / `mcp:server:status`）。
   * 注册为全局监听器（不绑定 sessionId），生命周期跟随 Core，dispose 时自动摘除。
   * 会话级对话事件请使用 SemaSession.on。
   */
  on = <T>(event: ProcessEvent, listener: (data: T) => void): this => {
    getEventBus().on(event, listener, null);
    this.procListeners.push({ event, fn: listener });
    return this;
  };
  once = <T>(event: ProcessEvent, listener: (data: T) => void): this => {
    const wrapper = (data: T) => {
      this.off(event, wrapper);
      listener(data);
    };
    return this.on(event, wrapper);
  };
  off = <T>(event: ProcessEvent, listener: (data: T) => void): this => {
    getEventBus().off(event, listener);
    this.procListeners = this.procListeners.filter(e => e.fn !== listener);
    return this;
  };

  // ==================== 模型管理 ====================
  addModel = (config: ModelConfig, skipValidation?: boolean): Promise<ModelUpdateData> => getModelManager().addNewModel(config, skipValidation);
  delModel = (ModelName: string): Promise<ModelUpdateData> => getModelManager().deleteModel(ModelName);
  switchModel = (ModelName: string): Promise<ModelUpdateData> => getModelManager().switchCurrentModel(ModelName);
  applyTaskModel = (config: TaskConfig): Promise<ModelUpdateData> => getModelManager().applyTaskModelConfig(config);
  getModelData = (): Promise<ModelUpdateData> => getModelManager().getModelData();
  getModelProfile = (provider: string, modelName: string): ModelProfile | null => getModelManager().getModelProfile(provider, modelName);

  // ==================== 文生图模型管理（进程级，无会话级覆盖） ====================
  addImageModel = (config: ImageModelConfig): Promise<ModelUpdateData> => getModelManager().addImageModel(config);
  delImageModel = (ModelName: string): Promise<ModelUpdateData> => getModelManager().deleteImageModel(ModelName);
  // 切换文生图模型指针；传空串停用文生图，generate_image 工具随之从工具列表移除
  switchImageModel = (ModelName: string): Promise<ModelUpdateData> => getModelManager().switchImageModel(ModelName);
  getImageModelProfile = (provider: string, modelName: string): ImageModelProfile | null => getModelManager().getImageModelProfile(provider, modelName);

  // ==================== 配置管理（全局） ====================
  updateCoreConfByKey = <K extends UpdatableCoreConfigKeys>(key: K, value: SemaCoreConfig[K]): void => {
    getConfManager().updateCoreConfByKey(key, value);
  };
  updateCoreConfig = (config: UpdatableCoreConfig): void => {
    getConfManager().updateCoreConfig(config);
  };
  // 更新全局禁用工具（黑名单），内部转换为白名单写入 useTools
  updateDisabledTools = (toolNames: string[] | null): void => {
    getConfManager().updateDisabledTools(toolNames);
  };

  // 全局默认工具信息
  getToolInfos = (): ToolInfo[] => getAllBuiltinToolInfos();

  // ==================== 工具API ====================
  fetchAvailableModels = (params: FetchModelsParams): Promise<FetchModelsResult> => fetchModels(params);
  testApiConnection = (params: ApiTestParams): Promise<ApiTestResult> => testApiConnection(params);
  getModelAdapter = (provider: string, modelName: string, baseURL: string) => inferAdapter({ provider, modelName, baseURL });
  // 与内核落盘产物同根（SEMA_ROOT 环境变量，缺省 ~/.sema）：宿主自建技能缓存、rg 缓存、粘贴附件等目录时用它拼路径
  static getSemaRootDir = (): string => resolveSemaRootDir();
  // 删除指定项目的全部历史与快照目录（外部主动清理，如 webui 会话级项目退场）；projectPath 缺省为 core 的 workingDir
  deleteProjectHistory = (projectPath?: string): void => deleteProjectHistory(projectPath);
  // 删除单个会话的历史文件（无日期与任意日期命名均清理）；projectPath 缺省为 core 的 workingDir
  deleteSessionHistory = (sessionId: string, projectPath?: string): void => deleteSessionHistory(sessionId, projectPath);

  // ==================== 插件市场管理 ====================
  addMarketplaceFromGit = (repo: string): Promise<MarketplacePluginsInfo> => getPluginsManager().addMarketplaceFromGit(repo);
  addMarketplaceFromDirectory = (dirPath: string): Promise<MarketplacePluginsInfo> => getPluginsManager().addMarketplaceFromDirectory(dirPath);
  updateMarketplace = (marketplaceName: string): Promise<MarketplacePluginsInfo> => getPluginsManager().updateMarketplace(marketplaceName);
  removeMarketplace = (marketplaceName: string): Promise<MarketplacePluginsInfo> => getPluginsManager().removeMarketplace(marketplaceName);
  installPlugin = (pluginName: string, marketplaceName: string, scope: PluginScopeKind, projectPath?: string): Promise<MarketplacePluginsInfo> => getPluginsManager().installPlugin(pluginName, marketplaceName, scope, projectPath);
  uninstallPlugin = (pluginName: string, marketplaceName: string, scope: PluginScopeKind, projectPath?: string): Promise<MarketplacePluginsInfo> => getPluginsManager().uninstallPlugin(pluginName, marketplaceName, scope, projectPath);
  enablePlugin = (pluginName: string, marketplaceName: string, scope: PluginScopeKind, projectPath?: string): Promise<MarketplacePluginsInfo> => getPluginsManager().enablePlugin(pluginName, marketplaceName, scope, projectPath);
  disablePlugin = (pluginName: string, marketplaceName: string, scope: PluginScopeKind, projectPath?: string): Promise<MarketplacePluginsInfo> => getPluginsManager().disablePlugin(pluginName, marketplaceName, scope, projectPath);
  updatePlugin = (pluginName: string, marketplaceName: string, scope: PluginScopeKind, projectPath?: string): Promise<MarketplacePluginsInfo> => getPluginsManager().updatePlugin(pluginName, marketplaceName, scope, projectPath);
  refreshMarketplacePluginsInfo = (): Promise<MarketplacePluginsInfo> => getPluginsManager().refreshMarketplacePluginsInfo();
  getMarketplacePluginsInfo = (): Promise<MarketplacePluginsInfo> => getPluginsManager().getMarketplacePluginsInfo();

  // ==================== Agents 管理 ====================
  getAgentsInfo = (concise?: boolean, refresh?: boolean): Promise<AgentConfig[]> => getAgentsManager().getAgentsInfo(concise, refresh);
  addAgentConf = (agentConf: AgentConfig): Promise<AgentConfig[]> => getAgentsManager().addAgentConf(agentConf);
  removeAgentConf = (name: string): Promise<AgentConfig[]> => getAgentsManager().removeAgentConf(name);

  // ==================== Skills 管理 ====================
  getSkillsInfo = (concise?: boolean, refresh?: boolean): Promise<SkillConfig[]> => getSkillsManager().getSkillsInfo(concise, refresh);
  removeSkillConf = (name: string): Promise<SkillConfig[]> => getSkillsManager().removeSkillConf(name);
  enableSkill = (name: string): Promise<SkillConfig[]> => getSkillsManager().setSkillEnabled(name, true);
  disableSkill = (name: string): Promise<SkillConfig[]> => getSkillsManager().setSkillEnabled(name, false);

  // ==================== Commands 管理 ====================
  getCommandsInfo = (concise?: boolean, refresh?: boolean): Promise<CommandConfig[]> => getCommandsManager().getCommandsInfo(concise, refresh);
  addCommandConf = (commandConf: CommandConfig): Promise<CommandConfig[]> => getCommandsManager().addCommandConf(commandConf);
  removeCommandConf = (name: string): Promise<CommandConfig[]> => getCommandsManager().removeCommandConf(name);

  // ==================== MCP 管理 ====================
  getMCPServerInfo = (): Promise<MCPServerInfo[]> => getMCPManager().getMCPServerConfigs();
  refreshMCPServerInfo = (): Promise<MCPServerInfo[]> => getMCPManager().refreshMCPServerConfigs();
  addMCPServer = (mcpConfig: MCPServerConfig): Promise<MCPServerInfo[]> => getMCPManager().addMCPServer(mcpConfig);
  removeMCPServer = (name: string): Promise<MCPServerInfo[]> => getMCPManager().removeMCPServer(name);
  reconnectMCPServer = (name: string): Promise<MCPServerInfo[]> => getMCPManager().reconnectMCPServer(name);
  disableMCPServer = (name: string): Promise<MCPServerInfo[]> => getMCPManager().disableMCPServer(name);
  enableMCPServer = (name: string): Promise<MCPServerInfo[]> => getMCPManager().enableMCPServer(name);
  updateMCPUseTools = (name: string, toolNames: string[] | null): Promise<MCPServerInfo[]> => getMCPManager().updateMCPUseTools(name, toolNames);

  // ==================== Memory 管理 ====================
  getMemoryInfo = (refresh?: boolean): Promise<MemoryConfig | null> => getMemoryManager().getMemoryInfo(refresh);

  // ==================== Rule 管理 ====================
  getRuleInfo = (refresh?: boolean): Promise<RuleConfig | null> => getRuleManager().getRuleInfo(refresh);

  // ==================== Hooks 管理 ====================
  // 合并后的 hooks 配置视图；refresh=true 重新加载配置，下一次 hook 触发即生效
  getHooksInfo = (refresh?: boolean): Promise<HooksInfo> => getHooksManager().getHooksInfo(refresh);
  // 增删只作用于用户级 / 项目级 hooks.json；启停写 settings 的 disabledHooks（写入层跟随条目所在层）；id 取自 getHooksInfo 的条目，host 条目只读
  addHook = (hookConf: HookConfig): Promise<HooksInfo> => getHooksManager().addHook(hookConf);
  removeHook = (id: string): Promise<HooksInfo> => getHooksManager().removeHook(id);
  enableHook = (id: string): Promise<HooksInfo> => getHooksManager().setHookEnabled(id, true);
  disableHook = (id: string): Promise<HooksInfo> => getHooksManager().setHookEnabled(id, false);

  // ==================== Design 设计资源 ====================
  getDesignSkillsInfo = (refresh?: boolean): Promise<DesignSkillInfo[]> => getDesignManager().getDesignSkillsInfo(refresh);
  getDesignSystemsInfo = (refresh?: boolean): Promise<DesignSystemInfo[]> => getDesignManager().getDesignSystemsInfo(refresh);

  // ==================== Cron 定时任务管理（全局） ====================
  getCronTasks = (): Promise<CronTask[]> => getCronManager().getTaskList();
  deleteCronTask = (id: string): boolean => getCronManager().deleteTask(id);
  enableCronTask = (id: string): boolean => getCronManager().enableTask(id);
  disableCronTask = (id: string): boolean => getCronManager().disableTask(id);

  // ==================== 使用统计（全局） ====================
  getUsageStats = (opts?: { product?: string }): Promise<UsageStatsData> => getUsageStatsManager().getUsageStats(opts);
  clearUsageStats = (product: string): Promise<void> => getUsageStatsManager().clearUsageStats(product);

  // ==================== 资源管理（进程级） ====================
  dispose = async () => {
    // 摘除进程级事件监听器
    this.procListeners.forEach(({ event, fn }) => getEventBus().off(event, fn as any));
    this.procListeners = [];

    // 关闭所有会话（会话 dispose 已各自关掉自己的 shell 与历史句柄，这里兜底清掉没走会话 dispose 的残留）
    getSessionPool().disposeAll();
    closeAllHistories();
    PersistentShell.disposeAll();

    // 使用统计：同步落盘并摘除监听（放在会话关闭之后，收尾期间的工具事件也能计入）
    getUsageStatsManager().dispose();

    // 释放全局单例
    getCronManager().dispose();
    getTaskManager().dispose();
    getPluginsManager().dispose();
    getMemoryManager().dispose();
    getRuleManager().dispose();
    getDesignManager().dispose();
    getHooksManager().dispose();

    // 事件 / LLM 日志是异步批量写的，退出前把队列收口，避免最后几行丢失
    flushLinesSync();
  };
}
