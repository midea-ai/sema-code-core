/**
 * SessionManager：把「注册表 + worker 池 + 快照/事件缓冲 + 前端订阅」串起来。
 * - 每个会话一份 SessionSnapshot（服务端权威），事件按 seq 缓冲用于断线补发
 * - 会话的 worker 按需（订阅/发消息时）拉起并 session.create({sessionId}) 恢复
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { WorkerPool, WorkerHandle } from './workers/pool';
import { RegistryStore, TRANSCRIPT_DIR, CONFIG_WORKSPACE, SEMA_DOCS_ROOT, writeJsonAtomicAsync, removeEmptyDateParent } from './registry/registry';
import type { AgentMode, CronGroup, CronTask, EventFrame, PermissionLevel, ReviewTurn, SessionRecord, SessionSnapshot } from '../../shared/types';
import { PROJECTS_PREVIEW } from '../../shared/types';
import { applyEvent, applyLocal, createSnapshot, pendingBlocks, reviewTurns, snapshotPage } from '../../shared/transcript';
import { FILE_EDIT_TOOLS, MAIN_AGENT_ID, SERVER_EVENTS } from '../../shared/protocol';
import {
  buildHandoffInstruction,
  extractHandoffResult,
  handoffFallbackPrompt,
  normalizeHandoffDocPath,
  parseHandoffCommand,
  shouldSuggestHandoff,
} from '../../shared/handoff';
import { DiffBaselines, createBaselines, resetTurn, resetAll, captureOnRead, computeCumulative, NEW_FILE_MAX_LINES, NEW_FILE_MAX_BYTES } from './turnDiff';
import { readPersistedCron, readPersistedTasks } from './workers/cronFile';
import { logErr } from './errlog';
import { perfEvent, perfWrite } from './perf';
import { performance } from 'perf_hooks';

/**
 * 断线补发缓冲上限：按字节封顶，不再按帧数。
 * 每帧带完整工具输出，帧数封顶时「3000 帧」可能是一百多 MB；按 MB 封顶更贴近真实占用。
 * 单帧开销常量用来计帧对象本身（seq/json 引用、数组项），避免大量小帧只按内容体积算。
 */
const BUFFER_MAX_BYTES = 8 * 1024 * 1024;
const FRAME_OVERHEAD_BYTES = 128;
/** 空闲期改动的落盘防抖窗口 */
const SAVE_DEBOUNCE_MS = 500;
/** 流式期间最多多久补写一次快照（整轮不落盘的话，进程被强杀会丢这一轮） */
const SAVE_MAX_STALE_MS = 30_000;
/** 快照分页：一页的估算体积上限与轮数上限（单轮超限时独自成页） */
const SNAPSHOT_PAGE_BYTES = 400 * 1024;
const SNAPSHOT_PAGE_TURNS = 10;
/**
 * 流式 chunk 合并窗口：窗口内同一条消息/同一个工具的增量拼成一帧再应用与广播。
 * 取一帧的时长，合并对观感无影响；帧数直接决定前端每帧的渲染次数。
 */
const CHUNK_COALESCE_MS = Math.max(0, Number(process.env.SEMA_WEBUI_CHUNK_MS ?? 16) || 0);
/** 可合并的事件：都是「往同一块里追加内容」的增量事件，拼接后语义等价 */
const COALESCE_EVENTS = new Set(['message:text:chunk', 'message:thinking:chunk', 'tool:execution:chunk']);
/** 空闲会话回收阈值：超时的常驻 SemaSession 关闭（历史已落盘，下次操作自动恢复） */
const SESSION_IDLE_MS = 20 * 60_000;
/** warm（打开会话预热）宽限期：期间没有真实输入即可回收，避免纯浏览历史会话长期续命 */
const WARM_GRACE_MS = 5 * 60_000;
/** 每个 worker 常驻 SemaSession 上限，超出部分按最旧优先回收 */
const MAX_LIVE_SESSIONS = 8;
/** cron keeper：持久化定时任务距触发不足该时长时，提前拉起 worker + 一个会话以便注入 */
const CRON_KEEPER_LEAD_MS = 3 * 60_000;
/** 已过触发时刻多久以内仍尝试拉起（core 加载时周期任务从 now 重算，一次性任务过期即丢，只是兜底） */
const CRON_KEEPER_LATE_MS = 60_000;
/** keeper 拉起的会话在触发时刻之后再保活多久（覆盖 core 60s tick + 执行排队的时间） */
const CRON_KEEP_AFTER_FIRE_MS = 5 * 60_000;
/** 防睡眠：定时任务距触发不足该时长即视为有工作（要比 keeper 的 lead 更早，保证 keeper 拉起时机器醒着） */
const KEEP_AWAKE_CRON_LEAD_MS = 5 * 60_000;
const CORE_WRITE_ACTIONS = new Set(['core.switchModel', 'core.addModel', 'core.delModel', 'core.applyTaskModel', 'core.addImageModel', 'core.delImageModel', 'core.switchImageModel']);

/** 退场上限：项目数、每项目会话数、独立会话数，超出按 lastActiveAt LRU 淘汰 */
const PROJECT_LIMIT = 20;
const SESSIONS_PER_PROJECT_LIMIT = 30;
const STANDALONE_SESSION_LIMIT = 30;

export interface Subscriber {
  /** 收一帧：事件帧是已序列化的字符串（服务端只序列化一次，多订阅者共用），其余广播是对象 */
  send(frame: any): void;
}

/** 断线补发缓冲里的一帧：seq 用于游标判断，json 是可直接下发的文本 */
interface BufferedFrame { seq: number; json: string; bytes: number }

/**
 * 图片附件只留路径：有原图路径的不再带 base64（写盘与下发都走这里），前端按 raw 接口读原图；
 * 没有路径的（旧快照 / core 落盘失败）只能留 base64，去掉图就没了。
 */
function stripImageData(blocks: SessionSnapshot['blocks']): SessionSnapshot['blocks'] {
  return blocks.map(b => (b.kind === 'user' && b.attachments?.some(a => a.path && a.dataUrl)
    ? { ...b, attachments: b.attachments.map(a => (a.path && a.dataUrl ? { media_type: a.media_type, path: a.path } : a)) }
    : b));
}

interface Runtime {
  snapshot: SessionSnapshot;
  /**
   * 断线补发缓冲：只留已序列化的帧（重发不再各订阅者各序列化一次），按字节封顶丢最旧。
   * 补不齐时 subscribe 返回 resync，前端重拉快照。
   */
  buffer: BufferedFrame[];
  bufferBytes: number;
  subscribers: Set<Subscriber>;
  saveTimer?: NodeJS.Timeout;
  /** 快照有改动待落盘：流式期间只标脏，回到空闲再写 */
  dirty?: boolean;
  /** 进行中的异步写（同一会话串行，写期间的改动合并成下一轮） */
  saving?: Promise<void>;
  /** 最近一次落盘完成时间：长轮次里超时补写一次，避免整轮只留在内存 */
  savedAt?: number;
  /** 运行时已删除（删会话 / 回退建分支失败）：在飞的写不要再落盘 */
  dead?: boolean;
  /** 落盘失败已记过一次日志（磁盘满/无权限时每轮事件都会失败，只记首次） */
  saveFailed?: boolean;
  /** 正在拉起 worker/创建会话的 promise（去重） */
  ensuring?: Promise<WorkerHandle>;
  /** cron keeper 为注入定时任务拉起的会话：该时刻前不做会话回收/退场（不改 lastActiveAt，不影响侧边栏排序） */
  keepUntil?: number;
  /** 最近一次拉活（warm/任何会话动作）时间：只提供 WARM_GRACE_MS 的短宽限，不改 lastActiveAt 以免影响侧边栏排序 */
  lastWarmAt?: number;
  /** 审阅总 diff 的轮级基线（内存态，丢失只是降级为拼接展示） */
  diffBase?: DiffBaselines;
  /** 待合并的流式 chunk：key → 已拼接的事件，order 保留首次出现顺序 */
  chunks?: { items: Map<string, { event: string; data: any }>; order: string[]; timer?: NodeJS.Timeout };
  /** 本轮异常标记（用户中断 / 会话报错 / 输入撤回） */
  turnAbnormal?: boolean;
  /** 本轮主代理是否已产出最终正文结论（非工具调用且文本非空） */
  turnHasConclusion?: boolean;
  /** 最近一轮是否正常产出结论进入空闲（用于兼容 state:update(idle) 与 conversation:usage 的到达顺序） */
  lastTurnCompleted?: boolean;
  /** /handoff 轮开始前的 blocks 下标；非空表示当前轮正在执行会话交接 */
  handoffTurnStartLen?: number | null;
  /** /handoff 轮内 write_file 写入的交接文档路径（提取首条输入时的兜底来源） */
  handoffWrittenDocPath?: string;
}

export class SessionManager extends EventEmitter {
  private runtimes = new Map<string, Runtime>();
  readonly pool: WorkerPool;
  private sessionReapTimer: NodeJS.Timeout;
  private cronKeeperTimer: NodeJS.Timeout;
  /** 退场时清理会话关联终端的钩子（由入口注入 TerminalManager.killBySession） */
  killTerminals?: (sid: string) => void;
  private evicting = false;
  private branching = new Set<string>();
  /** 每个会话的事件串行队列（见 enqueueEvent） */
  private eventQueues = new Map<string, Promise<void>>();
  /** 独立会话备用 worker：草稿页未选项目时预先占好目录并拉起 worker，首条消息直接复用，免冷启动 */
  private spare?: { id: string; workingDir: string };
  private sparing?: Promise<void>;
  /** 当前全局默认主模型（来自 configWorker），用于给未记录 mainModel 的会话在复用存活 worker 时对齐最新全局主模型 */
  private globalMainModel?: string;

  constructor(readonly registry: RegistryStore, entryPath: string) {
    super();
    this.pool = new WorkerPool({
      entryPath,
      maxWorkers: () => registry.getSettings().maxWorkers ?? 8,
      exemptDirs: new Set([CONFIG_WORKSPACE]),
      // 内置工具黑名单存在 settings 顶层（不进 coreConfig），拉起 worker 时并入构造参数，core 换算成 useTools 白名单
      getCoreConfig: () => { const s = registry.getSettings(); return { ...s.coreConfig, disabledTools: s.disabledTools ?? null }; },
      isSessionBusy: (sid) => {
        const rt = this.runtimes.get(sid);
        return !!rt && (rt.snapshot.state === 'processing' || pendingBlocks(rt.snapshot).length > 0);
      },
      onCronWorkerReclaimed: (dir, sids, reason) => this.onCronWorkerReclaimed(dir, sids, reason),
    });
    this.sessionReapTimer = setInterval(() => { void this.reapSessions().catch(() => undefined); }, 60_000);
    this.sessionReapTimer.unref?.();
    this.cronKeeperTimer = setInterval(() => { void this.cronKeeperTick().catch(() => undefined); }, 60_000);
    this.cronKeeperTimer.unref?.();
    // 启动即跑一轮：服务重启期间临近触发的持久化任务尽快接管
    setTimeout(() => { void this.cronKeeperTick().catch(() => undefined); }, 2_000).unref?.();
    this.pool.on('event', (dir: string, sid: string, event: string, data: any) => this.onEvent(sid, event, data));
    // mcp:server:status 前端只当「有变化」的信号（收到后重拉接口），不带 payload
    this.pool.on('proc-event', (workingDir: string, event: string, data: any) =>
      this.broadcastAll(event === 'mcp:server:status' ? { event, workingDir } : { event, data, workingDir }));
    this.pool.on('exit', (dir: string, sids: string[], code: number | null) => this.onWorkerExit(sids, code));
  }

  // ==================== 快照 / 落盘 ====================

  private transcriptPath(id: string) { return path.join(TRANSCRIPT_DIR, `${id}.json`); }

  /**
   * 快照落盘。快问记录与会话级主模型只留在内存里（服务存活期间可见，重启即清空），不写进文件；
   * 附图有原图路径的不写 base64，重新加载后按路径读 core 附件目录里的原图。内存里的快照不动
   */
  private async writeSnapshot(snapshot: SessionSnapshot) {
    // 快照只被本服务读取，紧凑写：带缩进的格式化会多花约两成序列化时间和一成体积。
    // 写盘走异步：序列化后的 JSON 交给 libuv 线程池，同步占用只剩序列化本身
    await writeJsonAtomicAsync(this.transcriptPath(snapshot.sessionId), { ...snapshot, blocks: stripImageData(snapshot.blocks), quickchats: undefined, mainModel: undefined, bgTasks: undefined, handoffBanner: undefined }, false);
  }

  private loadRuntime(id: string): Runtime {
    let rt = this.runtimes.get(id);
    if (rt) return rt;
    const rec = this.registry.getSession(id);
    if (!rec) throw new Error(`会话不存在: ${id}`);
    let snapshot: SessionSnapshot | undefined;
    try {
      const file = this.transcriptPath(id);
      if (fs.existsSync(file)) snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* 损坏则重建 */ }
    if (!snapshot) snapshot = createSnapshot({ sessionId: id, workingDir: rec.workingDir, agentMode: rec.agentMode, permissionLevel: rec.permissionLevel });
    // 快问记录、会话级主模型、运行中后台任务与 50% 交接建议条不持久化：旧版/外部写进文件的加载时丢弃
    snapshot.quickchats = undefined;
    snapshot.mainModel = undefined;
    snapshot.bgTasks = undefined;
    snapshot.handoffBanner = undefined;
    // 归一化旧快照：遗留的排队输入从未被处理（队列随进程消失，也不在 core 历史里），
    // 移除以免错切轮次、卡住分支或提供无效回退锚点
    if (snapshot.blocks.some(b => b.kind === 'user' && b.queued)) {
      snapshot.blocks = snapshot.blocks.filter(b => !(b.kind === 'user' && b.queued));
    }
    // 归一化旧快照：旧版把后台任务结束写成 info 提示条「后台任务结束（status）：summary」，转成可并入工具组的 bg-task 行
    const legacyBg = /^后台任务结束（(completed|failed|killed)）：/;
    snapshot.blocks = snapshot.blocks.map(b => {
      if (b.kind !== 'notice' || b.noticeType !== 'info') return b;
      const m = legacyBg.exec(b.text);
      return m ? { ...b, noticeType: 'bg-task' as const, taskStatus: m[1] as 'completed' | 'failed' | 'killed', text: b.text.slice(m[0].length) } : b;
    });
    // 服务端重启后：上次若停在 processing，标为中断（并补一次落盘，磁盘上的状态别停在 processing）
    const interrupted = snapshot.state === 'processing';
    if (interrupted) {
      applyEvent(snapshot, 'session:interrupted', { agentId: 'main', content: '服务已重启，本轮已中断', workerExited: true }, snapshot.seq + 1);
      applyEvent(snapshot, 'state:update', { state: 'idle' }, snapshot.seq + 1);
    }
    snapshot.workingDir = rec.workingDir;
    rt = { snapshot, buffer: [], bufferBytes: 0, subscribers: new Set(), savedAt: Date.now() };
    this.runtimes.set(id, rt);
    if (interrupted) this.afterChange(rt);
    return rt;
  }

  /**
   * 快照有改动：标脏。流式期间不落盘（现在每秒 1–2 次、每次二十多毫秒占住主线程），
   * 回到空闲那一拍立即写一次；空闲期的偶发改动按防抖写。
   * 长轮次里超过 {@link SAVE_MAX_STALE_MS} 补写一次，避免整轮只留在内存里。
   */
  private afterChange(rt: Runtime, turnEnd = false) {
    rt.dirty = true;
    if (turnEnd) { this.flushSaveNow(rt); return; }
    if (rt.snapshot.state === 'processing') {
      if (Date.now() - (rt.savedAt ?? 0) > SAVE_MAX_STALE_MS) this.flushSaveNow(rt);
      return;
    }
    this.scheduleSave(rt);
  }

  private scheduleSave(rt: Runtime) {
    if (rt.saveTimer || rt.saving || rt.dead) return;
    rt.saveTimer = setTimeout(() => {
      rt.saveTimer = undefined;
      void this.flushSave(rt);
    }, SAVE_DEBOUNCE_MS);
  }

  /** 立刻写（不等防抖）：轮末、超时补写、退出前用 */
  private flushSaveNow(rt: Runtime) {
    if (rt.saveTimer) { clearTimeout(rt.saveTimer); rt.saveTimer = undefined; }
    void this.flushSave(rt);
  }

  /** 串行写：同一会话同一时刻只有一次；写期间来的改动合并成下一轮，不排队成多次写 */
  private flushSave(rt: Runtime): Promise<void> {
    if (rt.saving) return rt.saving;
    if (rt.dead || !rt.dirty) return Promise.resolve();
    rt.dirty = false;
    const t0 = performance.now();
    rt.saving = (async () => {
      try {
        await this.writeSnapshot(rt.snapshot);
        rt.saveFailed = false;
        rt.savedAt = Date.now();
      } catch (e: any) {
        rt.dirty = true;
        if (!rt.saveFailed) logErr('transcript', `会话 ${rt.snapshot.sessionId} 落盘失败（后续同类失败不再记录）:`, e?.message || e);
        rt.saveFailed = true;
      } finally {
        perfWrite(performance.now() - t0);
        rt.saving = undefined;
      }
    })();
    // 写期间的改动：空闲时补一次防抖写，流式中的等轮末
    void rt.saving.then(() => { if (rt.dirty && !rt.dead && rt.snapshot.state !== 'processing') this.scheduleSave(rt); });
    return rt.saving;
  }

  /** 退出时等待在飞的写，并把写入期间产生的改动继续写完；写失败则不无限重试。 */
  private async flushPendingSave(rt: Runtime): Promise<void> {
    do {
      if (rt.saveTimer) { clearTimeout(rt.saveTimer); rt.saveTimer = undefined; }
      await this.flushSave(rt);
    } while (rt.dirty && !rt.dead && !rt.saveFailed);
  }

  /** 先等已开始的原子写完成，再删除正式文件，避免 rename 把文件写回来。 */
  private async discardRuntime(sid: string): Promise<void> {
    const rt = this.runtimes.get(sid);
    if (rt?.saveTimer) { clearTimeout(rt.saveTimer); rt.saveTimer = undefined; }
    if (rt) {
      rt.dead = true;
      if (rt.saving) await rt.saving;
    }
    this.runtimes.delete(sid);
    try { fs.unlinkSync(this.transcriptPath(sid)); } catch { /* ignore */ }
  }

  /**
   * 分页快照（HTTP 下发用）：只带尾部若干轮的块，向上滚动时按 page.oldestBlockId 往前翻。
   * 图片附件只下发路径（原图走 raw 接口），审阅索引也不随快照走——它是全部轮次的文件改动，
   * 长会话里有几百 KB，改由 getReview 在打开审阅面板时按需取。
   * before 为上一页首块 id；不带则取尾部。
   */
  getSnapshot(id: string, opts: { before?: string } = {}): SessionSnapshot {
    const snap = this.loadRuntime(id).snapshot;
    const { blocks, page } = snapshotPage(snap.blocks, { before: opts.before, maxBytes: SNAPSHOT_PAGE_BYTES, maxTurns: SNAPSHOT_PAGE_TURNS });
    const tail = blocks.length === snap.blocks.length;
    return {
      ...snap,
      blocks: stripImageData(blocks),
      // 当前轮次状态与流式消息只属于尾部那一页
      ...(tail ? {} : { turn: null, streamingId: undefined }),
      page,
    };
  }

  /** 审阅索引（全部轮次的文件改动，含未加载的轮次）：打开审阅面板时取，轮次号从会话开头稳定编号 */
  getReview(id: string): ReviewTurn[] {
    return reviewTurns(this.loadRuntime(id).snapshot.blocks);
  }

  // ==================== 事件 ====================

  /**
   * 新建文件事件核心只带前几行预览：在事件到达的此刻读盘补成全量内容（此时磁盘内容就是刚写入的内容，
   * 与本轮真实新增一致），补全后的 patch 随快照落盘，之后文件再被改动审阅里仍是当时的内容。
   * 超限/读取失败/内容对不上（极小概率已被后续工具改过）则保留预览，由前端按 diffText 显示省略提示。
   */
  private backfillNewFilePatch(sid: string, event: string, data: any) {
    if (event !== 'tool:execution:complete' || !FILE_EDIT_TOOLS.has(data?.toolName)) return;
    const c = data?.content;
    if (!c || c.type !== 'new' || !Array.isArray(c.patch) || c.patch.length !== 1) return;
    const h = c.patch[0];
    const preview: string[] = Array.isArray(h?.lines) ? h.lines : [];
    if (!h || h.oldLines !== 0 || typeof h.newLines !== 'number' || h.newLines <= preview.length) return;
    if (h.newLines > NEW_FILE_MAX_LINES) return;
    const rec = this.registry.getSession(sid);
    const title = String(data?.title || '');
    if (!rec || !title) return;
    try {
      const abs = path.isAbsolute(title) ? title : path.resolve(rec.workingDir, title);
      if (fs.statSync(abs).size > NEW_FILE_MAX_BYTES) return;
      const lines = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map(l => '+' + l);
      // 行数或开头与事件预览不符 = 文件已被改过，放弃补全保证真实性
      if (lines.length !== h.newLines || !preview.every((l, i) => lines[i] === l)) return;
      data.content = { ...c, patch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: lines.length, lines }], diffText: '' };
    } catch { /* 读不到（已删/权限）则保留预览 */ }
  }

  /**
   * 审阅总 diff 维护：轮次边界重置轮级基线（与 shared/transcript 的轮次逻辑对齐），
   * 编辑完成事件读盘重算「轮前→当前」的总 diff，附加到 data.cumulative
   * （不动 data.content，聊天流工具卡片仍显示单步 diff；「全部」视图改由 core 会话基线查询提供）。
   */
  private async updateReviewDiff(sid: string, rt: Runtime, event: string, data: any): Promise<void> {
    // 轮内注入（injected）不是轮次边界：不重置轮级基线，同一文件注入前后的改动仍算进同一轮的总 diff
    if (event === 'input:processing') { if (rt.diffBase && !data?.injected) resetTurn(rt.diffBase); return; }
    if (event === 'state:update') { if (rt.diffBase && data?.state !== 'processing') resetTurn(rt.diffBase); return; }
    if (event === 'session:cleared' || event === 'plan:implement') { if (rt.diffBase) resetAll(rt.diffBase); return; }
    // 恢复会话：core 沿用历史读时间戳，这些文件可不重读直接编辑，此刻先捕获内容作基线来源
    if (event === 'session:ready') {
      const rec = this.registry.getSession(sid);
      const stamps = data?.readFileTimestamps;
      if (rec && stamps && typeof stamps === 'object') {
        const b = rt.diffBase ??= createBaselines();
        await Promise.all(Object.keys(stamps).map(p => captureOnRead(b, rec.workingDir, p)));
      }
      return;
    }
    // @文件引用：内部直调 ViewFileTool 设置读时间戳但不发工具执行事件，同样要捕获
    if (event === 'file:reference') {
      const rec = this.registry.getSession(sid);
      if (rec && Array.isArray(data?.references)) {
        const b = rt.diffBase ??= createBaselines();
        await Promise.all(data.references
          .filter((ref: any) => ref?.type === 'file' && ref.name)
          .map((ref: any) => captureOnRead(b, rec.workingDir, String(ref.name))));
      }
      return;
    }
    if (event !== 'tool:execution:complete') return;
    const rec = this.registry.getSession(sid);
    const title = String(data?.title || '');
    if (!rec || !title) return;
    const b = rt.diffBase ??= createBaselines();
    if (data?.toolName === 'view_file') { await captureOnRead(b, rec.workingDir, title); return; }
    if (!FILE_EDIT_TOOLS.has(data?.toolName)) return;
    // 总 diff 不依赖事件里的 hunks（core 强制改前必读，基线由 lastKnown 提供），content 只用来识别新建
    const cum = await computeCumulative(b, rec.workingDir, title, data?.content);
    if (cum) data.cumulative = cum;
  }

  /**
   * 流式增量进合并缓冲：同一条消息（或同一个工具）在一个窗口内的多个 chunk 拼成一帧。
   * 返回 true 表示已被缓冲，调用方不要再处理本条事件。
   */
  private bufferChunk(rt: Runtime, event: string, data: any): boolean {
    // 0 = 关闭合帧（对照测使用，与改前行为一致）
    if (!CHUNK_COALESCE_MS || !COALESCE_EVENTS.has(event)) return false;
    // 工具输出不是字符串（对象 / 结构化数据）时不参与拼接，交给调用方按原路径处理
    if (event === 'tool:execution:chunk' && typeof data?.content !== 'string') return false;
    const id = String(event === 'tool:execution:chunk' ? data?.toolId ?? '' : data?.id ?? '');
    const key = `${event}:${id}`;
    const c = rt.chunks ??= { items: new Map<string, { event: string; data: any }>(), order: [] as string[] };
    const cur = c.items.get(key);
    if (cur) {
      cur.data = event === 'tool:execution:chunk'
        ? { ...cur.data, content: String(cur.data.content || '') + data.content }
        : { ...cur.data, delta: String(cur.data.delta || '') + String(data?.delta ?? '') };
    } else {
      c.items.set(key, { event, data: { ...data } });
      c.order.push(key);
    }
    if (!c.timer) {
      const sid = rt.snapshot.sessionId;
      c.timer = setTimeout(() => { c.timer = undefined; void this.enqueueEvent(sid, () => this.flushChunks(rt)); }, CHUNK_COALESCE_MS);
      c.timer.unref?.();
    }
    return true;
  }

  /** 把合并缓冲按首次出现顺序依次应用并广播；seq 在这里连续分配，前端看到的语义不变 */
  private async flushChunks(rt: Runtime): Promise<void> {
    const c = rt.chunks;
    if (!c) return;
    if (c.timer) { clearTimeout(c.timer); c.timer = undefined; }
    if (!c.order.length) return;
    const items = c.order.map(k => c.items.get(k)).filter((x): x is { event: string; data: any } => !!x);
    c.items.clear();
    c.order = [];
    for (const it of items) await this.emitEvent(rt, it.event, it.data);
  }

  /**
   * 同一会话的事件串行处理：读盘改异步后，「应用事件」与「广播」之间出现了 await，
   * 不排队的话后到的事件会插到前面去（seq 顺序、以及依赖前一事件的 diff 基线都会错）。
   */
  private enqueueEvent(sid: string, task: () => Promise<void>): Promise<void> {
    const prev = this.eventQueues.get(sid) ?? Promise.resolve();
    const next = prev.then(task).catch((e: any) => logErr('sessions', `会话 ${sid} 事件处理异常:`, e?.message || e));
    this.eventQueues.set(sid, next);
    void next.then(() => { if (this.eventQueues.get(sid) === next) this.eventQueues.delete(sid); });
    return next;
  }

  private onEvent(sid: string, event: string, data: any) {
    void this.enqueueEvent(sid, () => this.processEvent(sid, event, data));
  }

  private async processEvent(sid: string, event: string, data: any) {
    let rt: Runtime;
    try { rt = this.loadRuntime(sid); } catch { return; }
    if (this.bufferChunk(rt, event, data)) return;
    // 非流式事件（complete / state / 工具结果…）到达前先冲刷：保证前端看到的顺序与产生顺序一致
    await this.flushChunks(rt);
    await this.emitEvent(rt, event, data);
  }

  private async emitEvent(rt: Runtime, event: string, data: any) {
    // 在合并之后计数：ev 反映实际应用并广播的帧数，合帧的效果直接体现在这个值上
    perfEvent();
    const sid = rt.snapshot.sessionId;
    const prevState = rt.snapshot.state;
    this.backfillNewFilePatch(sid, event, data);
    await this.updateReviewDiff(sid, rt, event, data);
    // readFileTimestamps 只有上面建 diff 基线用（全部读过的文件路径），不进缓冲、不推给浏览器
    if (event === 'session:ready' && data?.readFileTimestamps) {
      const { readFileTimestamps: _stamps, ...rest } = data;
      data = rest;
    }

    // 交接轮与 50% 上下文提示所需的轮次状态追踪
    if (event === 'session:cleared') {
      rt.turnAbnormal = false;
      rt.turnHasConclusion = false;
      rt.lastTurnCompleted = false;
      rt.handoffTurnStartLen = null;
      rt.handoffWrittenDocPath = undefined;
    } else if (event === 'session:interrupted') {
      if ((data?.agentId || MAIN_AGENT_ID) === MAIN_AGENT_ID) rt.turnAbnormal = true;
    } else if (event === 'session:error') {
      rt.turnAbnormal = true;
    } else if (event === 'input:retracted') {
      rt.turnAbnormal = true;
      rt.handoffTurnStartLen = null;
      rt.handoffWrittenDocPath = undefined;
    } else if (event === 'message:complete') {
      const agentId = data?.agentId || MAIN_AGENT_ID;
      if (agentId === MAIN_AGENT_ID && !data?.hasToolCalls && typeof data?.content === 'string' && data.content.trim().length > 0) {
        rt.turnHasConclusion = true;
      }
    } else if (event === 'tool:execution:complete' && rt.handoffTurnStartLen != null && data?.toolName === 'write_file') {
      const candidates = [
        data.filePath,
        data.path,
        data.args?.file_path,
        data.args?.path,
        data.title,
        typeof data.content === 'string' ? data.content : '',
      ];
      for (const c of candidates) {
        if (typeof c === 'string') {
          const found = normalizeHandoffDocPath(c);
          if (found) {
            rt.handoffWrittenDocPath = found;
            break;
          }
        }
      }
    }

    const seq = rt.snapshot.seq + 1;
    applyEvent(rt.snapshot, event, data, seq);
    // 序列化一次：进补发缓冲、发给所有订阅者都用这一份文本（多标签页不再各序列化一遍）
    const json = JSON.stringify({ event, sessionId: sid, seq, data } as EventFrame);
    const bytes = json.length + FRAME_OVERHEAD_BYTES;
    rt.buffer.push({ seq, json, bytes });
    rt.bufferBytes += bytes;
    // 按字节封顶丢最旧：单帧就超上限时缓冲清空，重连的客户端走重拉快照
    while (rt.bufferBytes > BUFFER_MAX_BYTES && rt.buffer.length) {
      const old = rt.buffer.shift()!;
      rt.bufferBytes -= old.bytes;
    }
    for (const s of rt.subscribers) s.send(json);
    // 回到空闲的那一拍立即写；流式期间只标脏（长轮次按超时补写）
    this.afterChange(rt, event === 'state:update' && rt.snapshot.state !== 'processing');

    // 副作用：注册表标题 / 活跃时间
    if (event === 'topic:update' && data?.title) {
      this.registry.updateSession(sid, { title: String(data.title) });
      this.broadcastRegistry();
    } else if (event === 'input:received' && (data?.source === 'cron' || data?.source === 'goal')) {
      // 定时任务 / 目标续轮触发：给所在 worker 续命（LRU/空闲判定用），但不更新会话 lastActiveAt（自动输入不算用户活跃）
      const rec = this.registry.getSession(sid);
      const w = rec ? this.pool.get(rec.workingDir) : undefined;
      if (w?.alive) w.lastUsed = Date.now();
    } else if (event === 'input:processing') {
      const rec = this.registry.getSession(sid);
      // 自动来源输入（cron 等）不作为会话标题
      if (rec && !rec.title && (!data?.source || data.source === 'user')) {
        // originalInput 存在就用它（空串 = 只有粘贴附件，不设标题，等下一条有正文的输入）
        const t = String(data?.originalInput ?? data?.input ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (t) this.registry.updateSession(sid, { title: t });
      }
      this.registry.touchSession(sid);
      this.broadcastRegistry();
      this.broadcastStatus();
    } else if (event === 'permissionLevel:update' && data?.level) {
      this.registry.updateSession(sid, { permissionLevel: data.level });
    } else if (event === 'state:update') {
      this.broadcastStatus();
      if (rt.snapshot.state === 'processing') {
        rt.turnAbnormal = false;
        rt.turnHasConclusion = false;
        rt.lastTurnCompleted = false;
      } else {
        const handoffStart = rt.handoffTurnStartLen ?? null;
        const handoffWritten = rt.handoffWrittenDocPath;
        rt.handoffTurnStartLen = null;
        rt.handoffWrittenDocPath = undefined;

        const isNormalFinish = prevState === 'processing' && !rt.turnAbnormal;
        const turnCompleted = isNormalFinish && !!rt.turnHasConclusion && handoffStart === null;
        rt.lastTurnCompleted = turnCompleted;

        if (turnCompleted) {
          await this.maybeShowHandoffBanner(sid, rt);
        }
        if (handoffStart !== null && isNormalFinish) {
          const turnAssistantText = rt.snapshot.blocks
            .slice(handoffStart)
            .filter(b => b.kind === 'assistant' && b.agentId === MAIN_AGENT_ID && typeof b.text === 'string')
            .map(b => (b as Extract<SessionSnapshot['blocks'][number], { kind: 'assistant' }>).text)
            .join('\n\n');
          const lang = this.registry.getSettings().coreConfig.lang === 'zh' ? 'zh' : 'en';
          const result = extractHandoffResult(turnAssistantText, handoffFallbackPrompt(lang), handoffWritten);
          if (result) {
            void this.executeHandoffToNewSession(sid, result.prompt);
          }
        }
      }
    } else if (event === 'conversation:usage') {
      if (rt.snapshot.handoffBanner === 'show' && !shouldSuggestHandoff(rt.snapshot.usage)) {
        await this.emitEvent(rt, 'handoff:banner', { status: undefined });
      } else if (rt.snapshot.state === 'idle' && rt.lastTurnCompleted) {
        await this.maybeShowHandoffBanner(sid, rt);
      }
    }
  }

  /** 仅项目会话：本轮正常产出结论后上下文首次 >= 50%，弹出一次性交接建议条 */
  private async maybeShowHandoffBanner(sid: string, rt: Runtime): Promise<void> {
    const rec = this.registry.getSession(sid);
    if (!rec?.projectId) return;
    if (rt.snapshot.handoffBanner) return;
    if (!shouldSuggestHandoff(rt.snapshot.usage)) return;
    await this.emitEvent(rt, 'handoff:banner', { status: 'show' });
  }

  /** /handoff 轮完成：在同项目下新建会话（继承模式/权限/钉住模型），广播通知前端并发送首条开场提示词 */
  private async executeHandoffToNewSession(sourceSessionId: string, prompt: string): Promise<void> {
    const sourceRec = this.registry.getSession(sourceSessionId);
    if (!sourceRec?.projectId) return;
    const sourceRt = this.runtimes.get(sourceSessionId);
    try {
      const created = await this.createSession({
        projectId: sourceRec.projectId,
        mainModel: sourceRt?.snapshot.mainModel,
        agentMode: sourceRt?.snapshot.agentMode ?? sourceRec.agentMode,
        permissionLevel: sourceRt?.snapshot.permissionLevel ?? sourceRec.permissionLevel,
      });
      await this.dispatch('session.processUserInput', created.record.id, { input: prompt });
      this.broadcastAll({
        event: SERVER_EVENTS.handoffCreated,
        data: { sourceSessionId, targetSessionId: created.record.id },
      });
    } catch (e: any) {
      logErr('sessions', `会话 ${sourceSessionId} 交接创建新会话失败:`, e?.message || e);
    }
  }

  /**
   * 会话状态摘要：侧栏圆点与后台完成提示用。
   * 前端可以释放不常驻的会话快照，靠这条广播维持状态，不需要为此保留整份快照。
   */
  private broadcastStatus() {
    this.broadcastAll({ event: SERVER_EVENTS.statusUpdate, data: this.statusMap() });
  }

  private onWorkerExit(sids: string[], code: number | null) {
    for (const sid of sids) {
      const rt = this.runtimes.get(sid);
      if (!rt) continue;
      if (rt.snapshot.state === 'processing' || pendingBlocks(rt.snapshot).length) {
        this.onEvent(sid, 'session:interrupted', { agentId: 'main', content: `core 进程已退出（code ${code}）`, workerExited: true });
        this.onEvent(sid, 'state:update', { state: 'idle' });
      }
    }
    this.broadcastLiveness();
  }

  private broadcastAll(frame: any) {
    const seen = new Set<Subscriber>();
    for (const rt of this.runtimes.values()) for (const s of rt.subscribers) seen.add(s);
    for (const s of this.globalSubscribers) seen.add(s);
    for (const s of seen) s.send(frame);
  }

  /** 全局订阅者（所有 WS 连接），用于 registry/model 更新广播 */
  readonly globalSubscribers = new Set<Subscriber>();
  broadcastRegistry() { this.broadcastAll({ event: SERVER_EVENTS.registryUpdate, data: this.registry.snapshot() }); }

  /** 存活会话：worker 进程活着且其中已创建该 SemaSession */
  liveSessionIds(): string[] {
    return this.pool.list().filter(w => w.alive).flatMap(w => [...w.sessions]);
  }
  private broadcastLiveness() { this.broadcastAll({ event: SERVER_EVENTS.livenessUpdate, data: { sessions: this.liveSessionIds() } }); }

  // ==================== 订阅 ====================

  subscribe(sub: Subscriber, sid: string, afterSeq?: number): { seq: number; resync: boolean } {
    const rt = this.loadRuntime(sid);
    rt.subscribers.add(sub);
    // 订阅只收事件（左侧角标/后台会话用），不拉起 worker；worker 由 session.warm（打开会话时）或实际动作按需拉起
    if (afterSeq === undefined || afterSeq >= rt.snapshot.seq) return { seq: rt.snapshot.seq, resync: false };
    const oldest = rt.buffer[0]?.seq;
    if (oldest === undefined || oldest > afterSeq + 1) return { seq: rt.snapshot.seq, resync: true };
    for (const f of rt.buffer) if (f.seq > afterSeq) sub.send(f.json);
    return { seq: rt.snapshot.seq, resync: false };
  }

  unsubscribe(sub: Subscriber, sid?: string) {
    if (sid) { this.runtimes.get(sid)?.subscribers.delete(sub); return; }
    for (const rt of this.runtimes.values()) rt.subscribers.delete(sub);
  }

  // ==================== worker / 会话存活 ====================

  private async ensureLive(sid: string): Promise<WorkerHandle> {
    const rt = this.loadRuntime(sid);
    rt.lastWarmAt = Date.now();
    if (rt.ensuring) return rt.ensuring;
    const rec = this.registry.getSession(sid)!;
    rt.ensuring = (async () => {
      if (!fs.existsSync(rec.workingDir)) {
        if (rec.projectId) throw new Error(`项目目录不存在: ${rec.workingDir}`);
        fs.mkdirSync(rec.workingDir, { recursive: true }); // 独立会话目录被删：重建后继续
      }
      const w = await this.pool.acquire(rec.workingDir);
      if (!w.sessions.has(sid)) {
        const created = await this.pool.request(w, 'session.create', undefined, {
          sessionId: sid,
          agentMode: rt.snapshot.agentMode,
          permissionLevel: rt.snapshot.permissionLevel,
          mainModel: rt.snapshot.mainModel || this.globalMainModel || undefined,
        });
        w.sessions.add(sid);
        this.broadcastLiveness();
        // 把 core 实际钉住的模型同步回内存快照并推给订阅者（本次服务运行期内保持，不落盘）
        const resolvedModel = typeof created?.mainModel === 'string' && created.mainModel ? created.mainModel : undefined;
        if (resolvedModel !== rt.snapshot.mainModel) {
          await this.enqueueEvent(sid, () => this.processEvent(sid, 'model:update', { modelName: resolvedModel || '' }));
        }
      }
      return w;
    })();
    try {
      return await rt.ensuring;
    } finally {
      rt.ensuring = undefined;
    }
  }

  /**
   * 进程级操作（模型/系统配置等全局 ~/.sema 配置）固定走专用 worker：
   * cwd 为 ~/.sema/webui/workspace（不在 macOS「文稿」授权范围内，也不会污染用户项目目录），与会话 worker 的回收互不影响。
   * 项目作用域的查询（P1：项目级 Skills/Agents/MCP 等）应按 projectId 路由到该项目的 worker，不走这里。
   */
  private async configWorker(): Promise<WorkerHandle> {
    fs.mkdirSync(CONFIG_WORKSPACE, { recursive: true });
    return this.pool.acquire(CONFIG_WORKSPACE);
  }

  /** 服务启动即拉起配置 worker（不等就绪）：首屏取模型列表不再等冷启动，也避开与会话 worker 同时冷启动 */
  prewarmConfigWorker() {
    void this.configWorker().catch(() => undefined);
  }

  /**
   * 扩展标签启停 MCP 后同步其他存活 worker：用户级 server 的禁用写在用户级 settings 全局生效，
   * 其他 worker 里的常驻连接要跟着断/连（refresh 仅重连有变动的 server）；发起的 worker 已由 core 处理完，跳过
   */
  private refreshMcpElsewhere(except: WorkerHandle) {
    for (const w of this.pool.list()) {
      if (w.alive && w !== except) void this.pool.request(w, 'core.refreshMCPServerInfo', undefined, {}).catch(() => null);
    }
  }

  /**
   * 扩展标签启停 hook 后同步其他存活 worker：用户级 / 插件 hook 的禁用写在用户级 settings 全局生效，
   * 其他 worker 的 hooks 缓存要重读；发起的 worker 已由 core 重载，跳过
   */
  private refreshHooksElsewhere(except: WorkerHandle) {
    for (const w of this.pool.list()) {
      if (w.alive && w !== except) void this.pool.request(w, 'core.refreshHooks', undefined, {}).catch(() => null);
    }
  }

  // ==================== 独立会话备用 worker ====================

  /**
   * 预热备用 worker：占一个独立会话目录并拉起 worker，不建会话记录。
   * 已有备用则只确保其 worker 存活（被空闲回收后重新拉起）；触顶时不预热，避免为预热淘汰在用 worker。失败静默。
   */
  private async warmSpare(): Promise<void> {
    if (this.sparing) return this.sparing;
    this.sparing = (async () => {
      if (this.spare && !fs.existsSync(this.spare.workingDir)) this.spare = undefined;
      if (!this.spare) {
        const id = randomUUID();
        this.spare = { id, workingDir: this.registry.allocStandaloneDir(id) };
      }
      const w = this.pool.get(this.spare.workingDir);
      if (w?.alive) { w.lastUsed = Date.now(); return; }
      if (!this.pool.hasCapacity()) return;
      await this.pool.acquire(this.spare.workingDir);
    })().catch(() => undefined).finally(() => { this.sparing = undefined; });
    return this.sparing;
  }

  /** 取走备用目录给新独立会话（worker 若已被回收也复用目录，不留空目录）；没有则返回 undefined */
  private takeSpare(): { id: string; workingDir: string } | undefined {
    const s = this.spare;
    this.spare = undefined;
    return s && fs.existsSync(s.workingDir) ? s : undefined;
  }

  /** 退出时清掉没用上的备用目录（worker 已随 pool.disposeAll 退出） */
  private discardSpare() {
    const s = this.spare;
    this.spare = undefined;
    if (!s) return;
    try {
      if (fs.existsSync(s.workingDir) && fs.readdirSync(s.workingDir).filter(n => n !== '.DS_Store').length === 0) {
        fs.rmSync(s.workingDir, { recursive: true, force: true });
        removeEmptyDateParent(s.workingDir);
      }
    } catch { /* ignore */ }
  }

  // ==================== 动作分发 ====================

  async dispatch(action: string, sid: string | undefined, payload: any): Promise<any> {
    if (action.startsWith('core.')) {
      if (action === 'core.updateCoreConfig' || action === 'core.updateDisabledTools' || action === 'core.refreshSkills' || action === 'core.refreshMCPServerInfo' || action === 'core.refreshDesign') {
        // 广播到全部存活 worker（core 配置 / 内置工具黑名单 / skill 列表 / MCP 连接均为进程内状态）；持久化由 http 层落盘
        await Promise.all(this.pool.list().filter(w => w.alive).map(w => this.pool.request(w, action, undefined, payload).catch(() => null)));
        return true;
      }
      const w = await this.configWorker();
      const result = await this.pool.request(w, action, undefined, payload);
      if ((action === 'core.getModelData' || CORE_WRITE_ACTIONS.has(action)) && result && typeof result === 'object') {
        const main = result?.taskConfig?.main || result?.modelName || '';
        this.globalMainModel = typeof main === 'string' && main ? main : undefined;
      }
      if (CORE_WRITE_ACTIONS.has(action)) {
        // core.switchModel 仅改全局默认主模型指针（已有会话各自钉住 mainModel、新会话显式传入），不必杀掉其他存活 worker；
        // 其余写操作变更 modelProfiles / quick / image 指针，其他 worker 空闲即重启、忙者 idle 后重启
        if (action !== 'core.switchModel') this.pool.markStale(w);
        // 删除模型后，清除内存中仍指向该模型的会话钉住记录；对仍在存活 worker 中的会话同步切换或关闭，
        // 避免同目录另一会话正忙阻止 worker 回收时，输入框已回退但后续输入仍发给已删模型
        if (action === 'core.delModel' && typeof payload?.modelName === 'string' && payload.modelName) {
          const deleted = payload.modelName;
          const fallback = this.globalMainModel;
          for (const [sid, rt] of this.runtimes) {
            if (rt.snapshot.mainModel !== deleted) continue;
            const rec = this.registry.getSession(sid);
            const sw = rec ? this.pool.get(rec.workingDir) : undefined;
            if (sw?.alive && sw.sessions.has(sid)) {
              let switched = false;
              if (fallback) {
                try {
                  await this.pool.request(sw, 'session.switchModel', sid, { modelName: fallback }, 10_000, { bump: false });
                  switched = true;
                } catch { /* stale worker 中无 fallback 时下面尝试关闭空闲会话 */ }
              }
              if (switched) continue;
              // 切换失败且会话空闲无后台任务时直接关闭，下次操作时按最新全局模型重建
              if (!this.isBusy(sid)) {
                const tasks = await this.pool.request(sw, 'session.getTaskList', sid, {}, 5_000, { bump: false }).catch(() => null);
                const hasRunning = Array.isArray(tasks) && tasks.some((t: any) => t?.status === 'running');
                if (!hasRunning) {
                  await this.pool.request(sw, 'session.close', sid, {}, 10_000, { bump: false }).catch(() => null);
                  sw.sessions.delete(sid);
                  this.broadcastLiveness();
                }
              }
            }
            this.onEvent(sid, 'model:update', { modelName: '' });
          }
        }
        this.broadcastAll({ event: SERVER_EVENTS.modelUpdate, data: result });
      }
      return result;
    }

    // ---------- 草稿页未选项目：预热独立会话备用 worker ----------
    if (action === 'draft.warm') {
      await this.warmSpare();
      return true;
    }

    // ---------- 项目级：按 projectId 路由到项目目录 worker ----------
    // project.warm：草稿页选中项目即拉起 worker（core 初始化会预载插件并联动加载 skills），
    // 首条消息免冷启动，也避免 skills 未加载完的时序窗口；失败静默（发消息时会走正式报错路径）
    // 其余 project.*（扩展标签在项目草稿页的变体）改名为 ext.* 交给 worker，与 session.* 变体同一处理
    if (action.startsWith('project.')) {
      const proj = this.registry.getProject(String(payload?.projectId || ''));
      if (!proj) throw new Error(`项目不存在: ${payload?.projectId}`);
      const w = await this.pool.acquire(proj.workingDir);
      if (action === 'project.warm') {
        // 顺带预载 commands/skills/agents 清单缓存，不阻塞返回
        void this.pool.request(w, 'core.getCommandsInfo', undefined, {}).catch(() => null);
        return true;
      }
      if (action === 'project.getCommandsInfo') return this.pool.request(w, 'core.getCommandsInfo', undefined, {});
      const result = await this.pool.request(w, action.replace('project.', 'ext.'), undefined, payload);
      if (action === 'project.toggleMcp' || action === 'project.updateMcpUseTools') this.refreshMcpElsewhere(w);
      if (action === 'project.toggleHook') this.refreshHooksElsewhere(w);
      return result;
    }

    if (!sid) throw new Error('缺少 sessionId');
    const rt = this.loadRuntime(sid);
    if (action === 'session.warm') {
      // 点开会话时才拉起该目录的 worker 并恢复会话（按需创建）；其他 worker 不动，正在运行的会话继续执行
      await this.ensureLive(sid);
      return true;
    }
    if (action === 'session.dismissHandoffBanner') {
      if (rt.snapshot.handoffBanner !== 'dismissed') {
        await this.enqueueEvent(sid, () => this.emitEvent(rt, 'handoff:banner', { status: 'dismissed' }));
      }
      return true;
    }

    let nextPayload = payload;
    let isHandoffInput = false;
    switch (action) {
      case 'session.updateAgentMode':
        applyLocal(rt.snapshot, { type: 'agentMode', mode: payload.mode });
        this.registry.updateSession(sid, { agentMode: payload.mode });
        this.afterChange(rt);
        break;
      case 'session.updatePermissionLevel':
        applyLocal(rt.snapshot, { type: 'permissionLevel', level: payload.level });
        this.registry.updateSession(sid, { permissionLevel: payload.level });
        this.afterChange(rt);
        break;
      case 'session.respondToToolPermission':
        applyLocal(rt.snapshot, { type: 'permission', toolId: payload.response?.toolId, selected: payload.response?.selected });
        this.afterChange(rt);
        break;
      case 'session.respondToPickOption':
        applyLocal(rt.snapshot, { type: 'pick', id: payload.blockId, answers: payload.response?.answers ?? null });
        this.afterChange(rt);
        break;
      case 'session.respondToPlanExit':
        applyLocal(rt.snapshot, { type: 'plan-exit', id: payload.blockId, selected: payload.response?.selected });
        this.afterChange(rt);
        break;
      case 'session.processUserInput': {
        const rawText = String(payload?.originalInput ?? payload?.input ?? '');
        const handoffReq = parseHandoffCommand(rawText);
        if (handoffReq) {
          const rec = this.registry.getSession(sid);
          if (!rec?.projectId) throw new Error('仅项目会话支持交接');
          if (rt.snapshot.state !== 'idle' || pendingBlocks(rt.snapshot).length > 0) {
            throw new Error('当前会话正在运行，请结束后再交接');
          }
          const hasContent = rt.snapshot.blocks.some(b => (b.kind === 'user' && !b.pending && !b.queued) || b.kind === 'assistant');
          if (!hasContent) throw new Error('当前会话暂无可交接内容');
          const lang = this.registry.getSettings().coreConfig.lang === 'zh' ? 'zh' : 'en';
          rt.handoffTurnStartLen = rt.snapshot.blocks.length;
          rt.handoffWrittenDocPath = undefined;
          isHandoffInput = true;
          nextPayload = {
            ...payload,
            input: buildHandoffInstruction(handoffReq.focus, lang),
            originalInput: rawText.trim(),
            attachments: undefined,
          };
        }
        this.registry.touchSession(sid);
        break;
      }
    }

    let w: WorkerHandle;
    let prevModel: string | undefined;
    let result: any;
    try {
      w = await this.ensureLive(sid);
      prevModel = action === 'session.switchModel' ? rt.snapshot.mainModel : undefined;
      result = await this.pool.request(w, action, sid, nextPayload);
    } catch (e) {
      if (isHandoffInput) {
        rt.handoffTurnStartLen = null;
        rt.handoffWrittenDocPath = undefined;
      }
      throw e;
    }
    if (action === 'session.switchModel') {
      const modelName = typeof result?.modelName === 'string' && result.modelName
        ? result.modelName
        : (typeof payload?.modelName === 'string' && payload.modelName ? payload.modelName : undefined);
      if (modelName) {
        try {
          // 无论在草稿页、任意会话输入框还是配置页切换模型，全局默认主模型均同步更新；其他已有会话保持各自内存钉住的模型不变
          const cw = await this.configWorker();
          const globalResult = await this.pool.request(cw, 'core.switchModel', undefined, { modelName });
          const globalMain = globalResult?.taskConfig?.main || globalResult?.modelName || modelName;
          this.globalMainModel = typeof globalMain === 'string' && globalMain ? globalMain : undefined;
          if (rt.snapshot.mainModel !== modelName) {
            applyLocal(rt.snapshot, { type: 'mainModel', modelName });
          }
          this.broadcastAll({ event: SERVER_EVENTS.modelUpdate, data: globalResult });
        } catch (err) {
          // 全局配置更新失败：把会话 worker 与内存快照回滚到切换前的模型，保持前后端一致
          if (prevModel && prevModel !== modelName) {
            await this.pool.request(w, 'session.switchModel', sid, { modelName: prevModel }).catch(() => null);
            if (rt.snapshot.mainModel !== prevModel) {
              applyLocal(rt.snapshot, { type: 'mainModel', modelName: prevModel });
            }
          }
          throw err;
        }
      }
    }
    if (action === 'session.toggleMcp' || action === 'session.updateMcpUseTools') this.refreshMcpElsewhere(w);
    if (action === 'session.toggleHook') this.refreshHooksElsewhere(w);
    // session.interrupt 仅中止当前主对话回合与前台子代理，不再补发 session.stopAllTasks 误杀运行中的后台任务（Shell / SubAgent / MCP）
    if (action === 'session.fork' && result?.ok !== false) {
      // 原地回退：截断该用户消息及其后的块
      const uuid = payload.messageUuid;
      const idx = rt.snapshot.blocks.findIndex(b => b.kind === 'user' && b.inputId === uuid);
      if (idx >= 0) {
        rt.snapshot.blocks = rt.snapshot.blocks.slice(0, idx);
        rt.snapshot.turn = null;
        rt.snapshot.streamingId = undefined;
        // 回退：轮基线作废；被恢复的文件内容已变且 core 刷了读时间戳（可不重读直接编辑），重新捕获
        if (rt.diffBase) {
          resetTurn(rt.diffBase);
          const rec = this.registry.getSession(sid);
          if (rec && Array.isArray(result?.restoredFiles)) {
            await Promise.all(result.restoredFiles.map((p: string) => captureOnRead(rt.diffBase!, rec.workingDir, String(p))));
          }
        }
        this.afterChange(rt);
        for (const s of rt.subscribers) s.send({ event: SERVER_EVENTS.sessionResync, data: { sessionId: sid } });
      }
    }
    return result;
  }

  // ==================== 生命周期 ====================

  /** 新会话：建注册表记录 + 立刻拉起 worker；启动失败回滚注册表/transcript/独立目录，不留垃圾。
   * 独立会话优先复用草稿页预热好的备用目录与 worker（ensureLive 命中已存活 worker，只做 session.create） */
  async createSession(opts: { projectId?: string; mainModel?: string; agentMode?: AgentMode; permissionLevel?: PermissionLevel }): Promise<{ record: SessionRecord; snapshot: SessionSnapshot }> {
    const rec = this.registry.createSession({
      projectId: opts.projectId,
      agentMode: opts.agentMode,
      permissionLevel: opts.permissionLevel,
      preallocated: opts.projectId ? undefined : this.takeSpare(),
    });
    const rt = this.loadRuntime(rec.id);
    if (opts.mainModel) rt.snapshot.mainModel = opts.mainModel;
    this.broadcastRegistry();
    try {
      await this.ensureLive(rec.id);
    } catch (e) {
      await this.discardRuntime(rec.id);
      this.registry.removeSession(rec.id);
      // 独立会话独占目录：本次刚创建的空目录，直接删除（不进废纸篓）
      if (!rec.projectId) { try { fs.rmSync(rec.workingDir, { recursive: true, force: true }); } catch { /* ignore */ } }
      this.broadcastRegistry();
      throw e;
    }
    // 新会话就绪后异步检查超限退场（新会话 lastActiveAt 最新，不会被淘汰）
    void this.evictOverflow();
    return { record: rec, snapshot: { ...rt.snapshot, blocks: stripImageData(rt.snapshot.blocks) } };
  }

  /** 分支到新聊天：core 复制模型历史，WebUI 复制展示快照，并在同目录 worker 中创建新的 SemaSession。
   * beforeMessageUuid：截断锚点（某条用户输入的 inputId），历史截到该输入之前；不传则全量复制。 */
  async branchSession(sourceId: string, beforeMessageUuid?: string): Promise<{ record: SessionRecord; snapshot: SessionSnapshot }> {
    if (this.branching.has(sourceId)) throw new Error('正在创建分支，请勿重复操作');
    const source = this.registry.getSession(sourceId);
    if (!source) throw new Error('源会话不存在');
    const sourceRt = this.loadRuntime(sourceId);
    if (sourceRt.snapshot.state !== 'idle' || pendingBlocks(sourceRt.snapshot).length > 0
      || sourceRt.snapshot.blocks.some(b => b.kind === 'user' && b.queued)) {
      throw new Error('会话处理中，请等待空闲后再分支');
    }
    // 展示快照的截断位置：与 core 历史截断同锚点，找不到说明快照与历史不一致，直接拒绝
    const cutIdx = beforeMessageUuid !== undefined
      ? sourceRt.snapshot.blocks.findIndex(b => b.kind === 'user' && b.inputId === beforeMessageUuid)
      : -1;
    if (beforeMessageUuid !== undefined && cutIdx < 0) throw new Error('分支锚点不存在');

    this.branching.add(sourceId);
    let targetId: string | undefined;
    let targetOwned = false;
    try {
      const worker = await this.ensureLive(sourceId);
      const result = await this.pool.request(worker, 'session.branch', sourceId, { beforeMessageUuid });
      if (!result?.ok) throw new Error(result?.error || '分支失败');
      targetId = String(result.sessionId || '');
      if (!targetId || this.registry.getSession(targetId)) throw new Error('分支会话 ID 无效或已存在');
      targetOwned = true;

      const record = this.registry.createBranchedSession(sourceId, targetId);
      const cloned = structuredClone(sourceRt.snapshot);
      // 有锚点时展示快照同步截断（不含锚点消息及其后的块），与 core 复制的历史对齐
      if (cutIdx >= 0) cloned.blocks = cloned.blocks.slice(0, cutIdx);
      const snapshot: SessionSnapshot = {
        ...cloned,
        sessionId: record.id,
        workingDir: record.workingDir,
        seq: 0,
        state: 'idle',
        agentMode: record.agentMode,
        permissionLevel: record.permissionLevel,
        mainModel: cloned.mainModel,
        blocks: [...cloned.blocks, {
          kind: 'branch-origin', id: `branch-origin:${record.id}`, ts: Date.now(),
          sourceSessionId: source.id, sourceTitle: source.title || '原聊天',
        }],
        turn: null,
        streamingId: undefined,
        historyLoaded: true,
        quickchats: undefined,
        bgTasks: undefined,
        handoffBanner: undefined,
      };
      const targetRt: Runtime = { snapshot, buffer: [], bufferBytes: 0, subscribers: new Set(), savedAt: Date.now() };
      this.runtimes.set(record.id, targetRt);
      await this.writeSnapshot(snapshot);

      // record 与 runtime 已建立，session:ready 等事件可安全落入目标快照。
      await this.ensureLive(record.id);
      this.broadcastRegistry();
      void this.evictOverflow();
      return { record, snapshot: { ...targetRt.snapshot, blocks: stripImageData(targetRt.snapshot.blocks) } };
    } catch (error) {
      if (targetId && targetOwned) {
        await this.discardRuntime(targetId);
        this.registry.removeSession(targetId);
        const worker = this.pool.get(source.workingDir);
        if (worker?.alive && worker.sessions.has(targetId)) {
          await this.pool.request(worker, 'session.close', targetId, {}).catch(() => null);
          worker.sessions.delete(targetId);
          this.broadcastLiveness();
        }
        await this.dispatch('core.deleteSessionHistory', undefined, { sessionId: targetId, projectPath: source.workingDir }).catch(() => null);
        this.broadcastRegistry();
      }
      throw error;
    } finally {
      this.branching.delete(sourceId);
    }
  }

  async closeSession(sid: string) {
    const rec = this.registry.getSession(sid);
    if (rec) {
      const w = this.pool.get(rec.workingDir);
      if (w?.alive && w.sessions.has(sid)) {
        await this.pool.request(w, 'session.close', sid, {}).catch(() => null);
        w.sessions.delete(sid);
        this.broadcastLiveness();
      }
      // 目录即将删除且已无其他会话/项目引用时，必须先等以它为 cwd 的 worker 真正退出。
      if (w?.alive && (rec.managedWorkingDir ?? !rec.projectId)
        && !this.registry.hasWorkingDirReference(rec.workingDir, sid)) await this.pool.kill(w);
    }
    await this.discardRuntime(sid);
  }

  isBusy(sid: string) {
    const rt = this.runtimes.get(sid);
    return !!rt && (rt.snapshot.state === 'processing' || pendingBlocks(rt.snapshot).length > 0);
  }

  // ==================== 超限退场 ====================

  /** 忙碌中、有前端订阅、或名下有非持久化定时任务的会话不参与退场 */
  private isEvictable(sid: string, cronGuard?: Set<string>): boolean {
    return !this.isBusy(sid) && (this.runtimes.get(sid)?.subscribers.size ?? 0) === 0 && !cronGuard?.has(sid) && !this.isKept(sid);
  }

  /** keeper 保活期内的会话（等待定时任务注入/执行） */
  private isKept(sid: string): boolean {
    const until = this.runtimes.get(sid)?.keepUntil;
    return until != null && until > Date.now();
  }

  /** 各存活 worker 的 worker.stats（失败的 worker 跳过） */
  private async workerStats(): Promise<Map<WorkerHandle, any>> {
    const out = new Map<WorkerHandle, any>();
    await Promise.all(this.pool.list().filter(w => w.alive).map(async w => {
      try { out.set(w, await this.pool.request(w, 'worker.stats', undefined, {}, 5_000, { bump: false })); } catch { /* 忙或已退出 */ }
    }));
    return out;
  }

  /** 名下有非持久化定时任务的会话集合（丢了就是真丢，退场/回收一律跳过） */
  private cronGuardedSessions(stats: Map<WorkerHandle, any>): Set<string> {
    const out = new Set<string>();
    for (const st of stats.values()) {
      for (const [sid, n] of Object.entries(st?.cron?.nonPersisted || {})) if (Number(n) > 0) out.add(sid);
    }
    return out;
  }

  /** 目录下是否仍有启用的持久化定时任务（退场项目时跳过，留给更旧的无任务项目先退） */
  private hasPersistedCron(workingDir: string): boolean {
    try { return readPersistedCron(workingDir).active > 0; } catch { return false; }
  }

  /** 退场一个会话：杀终端 → 关闭对应 SemaSession → 删 transcript → 移除注册表记录 */
  private async evictSession(sid: string): Promise<SessionRecord | undefined> {
    this.killTerminals?.(sid);
    await this.closeSession(sid);
    return this.registry.removeSession(sid);
  }

  /**
   * 超限退场（LRU，均按 lastActiveAt）：
   * 1. 独立会话超 {@link STANDALONE_SESSION_LIMIT}：移除注册表/transcript + 硬删独占目录 + 删 core 对应 history 项目
   * 2. 项目内会话超 {@link SESSIONS_PER_PROJECT_LIMIT}：移除注册表/transcript + 删 core 该会话历史文件（项目目录不动）
   * 3. 项目超 {@link PROJECT_LIMIT}：仅移除索引及其会话记录/transcript，磁盘与 core history 均保留，重新导入可恢复；
   *    侧边栏显示顺序排在前 PROJECTS_PREVIEW 个的项目不参与
   */
  async evictOverflow(): Promise<void> {
    if (this.evicting) return;
    this.evicting = true;
    try {
      let changed = false;
      const cronGuard = this.cronGuardedSessions(await this.workerStats());
      const byActiveDesc = (a: { lastActiveAt: number }, b: { lastActiveAt: number }) => b.lastActiveAt - a.lastActiveAt;

      // 1) 独立会话
      const standalone = this.registry.listSessions().filter(s => !s.projectId).sort(byActiveDesc);
      for (const rec of standalone.slice(STANDALONE_SESSION_LIMIT)) {
        // 待淘汰列表是 await 之前取的：期间会话可能已被删除或归档为项目，按最新记录复核
        const cur = this.registry.getSession(rec.id);
        if (!cur || cur.projectId) continue;
        if (!this.isEvictable(rec.id, cronGuard)) continue;
        await this.evictSession(rec.id);
        const hasOtherRef = this.registry.hasWorkingDirReference(rec.workingDir);
        // 仅 WebUI 管理且已无引用的目录可硬删；共享目录只清理本会话产物。
        const managedRoot = path.resolve(SEMA_DOCS_ROOT) + path.sep;
        if ((rec.managedWorkingDir ?? !rec.projectId) && !hasOtherRef && path.resolve(rec.workingDir).startsWith(managedRoot)) {
          try { fs.rmSync(rec.workingDir, { recursive: true, force: true }); } catch { /* ignore */ }
          removeEmptyDateParent(rec.workingDir);
          await this.dispatch('core.deleteProjectHistory', undefined, { projectPath: rec.workingDir })
            .catch((e: any) => logErr('evict', '删除 history 项目失败:', e?.message || e));
        } else {
          await this.dispatch('core.deleteSessionHistory', undefined, { sessionId: rec.id, projectPath: rec.workingDir })
            .catch((e: any) => logErr('evict', '删除会话历史失败:', e?.message || e));
        }
        changed = true;
      }

      // 2) 项目内会话
      const byProject = new Map<string, SessionRecord[]>();
      for (const s of this.registry.listSessions()) {
        if (!s.projectId) continue;
        const list = byProject.get(s.projectId) || [];
        list.push(s);
        byProject.set(s.projectId, list);
      }
      for (const [pid, list] of byProject) {
        const proj = this.registry.getProject(pid);
        list.sort(byActiveDesc);
        for (const rec of list.slice(SESSIONS_PER_PROJECT_LIMIT)) {
          if (!this.isEvictable(rec.id, cronGuard)) continue;
          await this.evictSession(rec.id);
          await this.dispatch('core.deleteSessionHistory', undefined, { sessionId: rec.id, projectPath: proj?.workingDir || rec.workingDir })
            .catch((e: any) => logErr('evict', '删除会话历史失败:', e?.message || e));
          changed = true;
        }
      }

      // 3) 项目：显示顺序排在前 PROJECTS_PREVIEW 个的不参与（用户拖到前面的就是关注的），其余按最近活跃排，超出名额的退场
      const ordered = this.registry.snapshot().projects;
      const keptTop = Math.min(ordered.length, PROJECTS_PREVIEW);
      const rest = ordered.slice(keptTop).sort(byActiveDesc);
      for (const proj of rest.slice(Math.max(0, PROJECT_LIMIT - keptTop))) {
        const sess = this.registry.listSessions().filter(s => s.projectId === proj.id);
        if (sess.some(s => !this.isEvictable(s.id, cronGuard))) continue;
        if (this.hasPersistedCron(proj.workingDir)) continue;
        for (const s of sess) { this.killTerminals?.(s.id); await this.closeSession(s.id); }
        this.registry.removeProject(proj.id);
        changed = true;
      }

      if (changed) this.broadcastRegistry();
    } catch (e: any) {
      logErr('evict', '退场失败:', e?.message || e);
    } finally {
      this.evicting = false;
    }
  }

  /**
   * 会话级回收：worker 内常驻的 SemaSession 空闲超时、或超出每 worker 上限时关闭。
   * 历史已由 core 落盘，用户再操作时 ensureLive 会自动 session.create 恢复，只回收内存态。
   * 忙会话（processing/未决交互）和有运行中后台任务的会话不回收。
   */
  private async reapSessions() {
    const now = Date.now();
    for (const w of this.pool.list()) {
      if (!w.alive) continue;
      // 名下有非持久化定时任务的会话不回收（关闭会话会连带清掉这些任务）
      let guarded = new Set<string>();
      try {
        const st = await this.pool.request(w, 'worker.stats', undefined, {}, 5_000, { bump: false });
        guarded = this.cronGuardedSessions(new Map([[w, st]]));
      } catch { continue; }
      const total = w.sessions.size;
      const idle = [...w.sessions]
        .filter(sid => !this.isBusy(sid) && !guarded.has(sid) && !this.isKept(sid))
        .map(sid => {
          const active = this.registry.getSession(sid)?.lastActiveAt ?? 0;
          const warm = this.runtimes.get(sid)?.lastWarmAt ?? 0;
          return { sid, t: Math.max(active, warm), active, warm };
        })
        .sort((a, b) => a.t - b.t);
      const excess = Math.max(0, total - MAX_LIVE_SESSIONS);
      for (let i = 0; i < idle.length; i++) {
        const { sid, active, warm } = idle[i];
        // 超限部分（最旧优先）无条件回收；其余仅回收空闲超时的：
        // 真实输入享受完整空闲阈值，warm（打开浏览/重连预热）只给短宽限
        if (i >= excess && (now - active <= SESSION_IDLE_MS || now - warm <= WARM_GRACE_MS)) continue;
        if (this.isBusy(sid)) continue;
        try {
          const tasks = await this.pool.request(w, 'session.getTaskList', sid, {}, 5_000, { bump: false });
          if (Array.isArray(tasks) && tasks.some((task: any) => task?.status === 'running')) continue;
          await this.pool.request(w, 'session.close', sid, {}, 10_000, { bump: false });
          w.sessions.delete(sid);
          this.broadcastLiveness();
        } catch { /* worker 忙或已退出，下一轮再试 */ }
      }
    }
  }

  // ==================== 定时任务守护 ====================

  /**
   * 持久化定时任务 worker 被回收后的处理：
   * - evict（触顶淘汰）：向该 worker 上的会话注入提示，用户能看到任务为何暂停
   * - idle / stale：正常路径，由 keeper 临近触发再拉起，不打扰用户
   */
  private onCronWorkerReclaimed(workingDir: string, sids: string[], reason: 'idle' | 'stale' | 'evict') {
    if (reason !== 'evict') return;
    for (const sid of sids) {
      if (!this.registry.getSession(sid)) continue;
      this.onEvent(sid, 'hook:notice', { kind: 'systemMessage', message: '进程数已达上限，本项目的定时任务进程已被回收；临近触发时会自动拉起，也可打开本项目任一会话立即恢复' });
    }
  }

  /** 持久化定时任务的扫描范围 = 项目目录 ∪ 会话目录：项目下会话全被删/退场时任务文件仍在，也要能触发 */
  private cronDirs(): Map<string, { projectId?: string; sessions: SessionRecord[] }> {
    const dirs = new Map<string, { projectId?: string; sessions: SessionRecord[] }>();
    for (const p of this.registry.snapshot().projects) dirs.set(p.workingDir, { projectId: p.id, sessions: [] });
    for (const rec of this.registry.listSessions()) {
      const e = dirs.get(rec.workingDir) || { projectId: rec.projectId, sessions: [] };
      e.sessions.push(rec);
      dirs.set(rec.workingDir, e);
    }
    return dirs;
  }

  /**
   * 是否有不该被系统睡眠打断的工作（桌面版据此阻止睡眠）：
   * 会话正在处理且没有等待用户的交互、worker 有运行中的后台任务、
   * 或定时任务将在 {@link KEEP_AWAKE_CRON_LEAD_MS} 内触发（持久化的看任务文件，非持久化的看 worker.stats）。
   * 等待权限确认的会话不算：卡在用户身上，机器醒着也没用。
   */
  async hasActiveWork(): Promise<boolean> {
    for (const rt of this.runtimes.values()) {
      if (rt.snapshot.state === 'processing' && pendingBlocks(rt.snapshot).length === 0) return true;
    }
    const now = Date.now();
    const soon = (at: number | null | undefined) => at != null && at - now <= KEEP_AWAKE_CRON_LEAD_MS;
    for (const st of (await this.workerStats()).values()) {
      if (Object.values(st?.runningTasks || {}).some(n => Number(n) > 0)) return true;
      if (soon(st?.cron?.nextFireAt)) return true;
    }
    for (const dir of this.cronDirs().keys()) {
      if (!fs.existsSync(path.join(dir, '.sema', 'scheduled_tasks.json'))) continue;
      const sum = readPersistedCron(dir, now);
      if (sum.active && soon(sum.nextFireAt)) return true;
    }
    return false;
  }

  /**
   * cron keeper（每分钟）：扫描注册表里所有目录的持久化定时任务文件，
   * 距最近触发不足 {@link CRON_KEEPER_LEAD_MS} 且该目录没有"活着且带会话"的 worker 时，
   * 拉起该目录最近活跃的会话（worker + session.create），让 core 重载任务并按时触发。
   * 受 maxWorkers 约束：拉起失败只记日志，下一轮重试。
   */
  private async cronKeeperTick() {
    const now = Date.now();
    for (const [dir, { projectId, sessions }] of this.cronDirs()) {
      if (!fs.existsSync(path.join(dir, '.sema', 'scheduled_tasks.json'))) continue;
      const sum = readPersistedCron(dir, now);
      if (!sum.active || sum.nextFireAt == null) continue;
      const delta = sum.nextFireAt - now;
      if (delta > CRON_KEEPER_LEAD_MS || delta < -CRON_KEEPER_LATE_MS) continue;

      const w = this.pool.get(dir);
      if (w?.alive && w.sessions.size > 0) {
        // 已有会话在 worker 里：仍给其中最近活跃的一个打保活标记，防止 reapSessions 在触发前把它关掉
        const live = [...w.sessions].map(id => this.registry.getSession(id)).filter((r): r is SessionRecord => !!r).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
        if (live) this.loadRuntime(live.id).keepUntil = sum.nextFireAt + CRON_KEEP_AFTER_FIRE_MS;
        continue;
      }

      let target = [...sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
      try {
        if (!target) {
          // 项目下没有会话：新建一个作为注入目标（独立会话目录没有 projectId，不会走到这里）
          if (!projectId) continue;
          target = this.registry.createSession({ projectId });
          this.loadRuntime(target.id);
          this.broadcastRegistry();
        }
        const rt = this.loadRuntime(target.id);
        rt.keepUntil = sum.nextFireAt + CRON_KEEP_AFTER_FIRE_MS;
        await this.ensureLive(target.id);
      } catch (e: any) {
        logErr('cron', `keeper 拉起失败 ${dir}:`, e?.message || e);
      }
    }
  }

  /**
   * 日程页：全部目录的定时任务。worker 存活 → 问 worker（含非持久化任务）；未拉起 → 读持久化文件。
   * 无任务的目录不返回；按最近触发时间升序。
   */
  async listAllCron(): Promise<CronGroup[]> {
    const now = Date.now();
    const dirs = new Map<string, SessionRecord[]>();
    for (const rec of this.registry.listSessions()) {
      const list = dirs.get(rec.workingDir) || [];
      list.push(rec);
      dirs.set(rec.workingDir, list);
    }
    for (const p of this.registry.snapshot().projects) if (!dirs.has(p.workingDir)) dirs.set(p.workingDir, []);
    const out: CronGroup[] = [];
    await Promise.all([...dirs].map(async ([dir, sessions]) => {
      const w = this.pool.get(dir);
      let tasks: CronTask[] = [];
      let live = false;
      if (w?.alive) {
        try { tasks = await this.pool.request(w, 'session.getCronTasks', undefined, {}, 5_000, { bump: false }); live = true; }
        catch { tasks = readPersistedTasks(dir, now); }
      } else {
        tasks = readPersistedTasks(dir, now);
      }
      if (!tasks.length) return;
      const latest = [...sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
      const proj = latest?.projectId ? this.registry.getProject(latest.projectId) : this.registry.snapshot().projects.find(p => p.workingDir === dir);
      out.push({ workingDir: dir, projectId: proj?.id, projectName: proj?.name || (latest?.title || path.basename(dir)), live, latestSessionId: latest?.id, tasks });
    }));
    const soonest = (g: CronGroup) => Math.min(...g.tasks.filter(t => t.status).map(t => t.nextFireAt[0] ?? Infinity), Infinity);
    return out.sort((a, b) => soonest(a) - soonest(b));
  }

  /** 日程页操作：worker 存活直接发；未拉起则临时拉起（之后按空闲规则回收），保证文件/disabled 记录由 core 统一改写 */
  async cronAction(workingDir: string, action: 'delete' | 'enable' | 'disable', id: string): Promise<boolean> {
    const w = await this.pool.acquire(workingDir);
    const act = action === 'delete' ? 'session.deleteCronTask' : action === 'enable' ? 'session.enableCronTask' : 'session.disableCronTask';
    return this.pool.request(w, act, undefined, { id });
  }

  /** 会话状态摘要（左侧角标用） */
  statusMap(): Record<string, { state: string; pending: number }> {
    const out: Record<string, { state: string; pending: number }> = {};
    for (const [sid, rt] of this.runtimes) out[sid] = { state: rt.snapshot.state, pending: pendingBlocks(rt.snapshot).length };
    return out;
  }

  async dispose() {
    clearInterval(this.sessionReapTimer);
    clearInterval(this.cronKeeperTimer);
    for (const rt of this.runtimes.values()) {
      if (rt.chunks?.timer) { clearTimeout(rt.chunks.timer); rt.chunks.timer = undefined; }
      if (rt.saveTimer) { clearTimeout(rt.saveTimer); rt.saveTimer = undefined; }
    }
    // 先把合并缓冲里未发出的增量（以及在飞的事件处理）按序落进快照，否则关服会丢掉最后一小段流式输出
    await Promise.all([...this.runtimes.entries()].map(([sid, rt]) => this.enqueueEvent(sid, () => this.flushChunks(rt))));
    // worker 退出期间还可能送来最后几个事件，收进快照后再统一落盘（异步写要等它写完）
    await this.pool.disposeAll();
    await Promise.all([...this.runtimes.entries()].map(([sid, rt]) => this.enqueueEvent(sid, () => this.flushChunks(rt))));
    await Promise.all([...this.runtimes.values()].map(rt => this.flushPendingSave(rt)));
    this.discardSpare();
  }
}
