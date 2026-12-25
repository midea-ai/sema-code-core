/**
 * 事件 → 消息块 reducer。服务端（维护快照/落盘）与前端（实时应用）共用同一份逻辑，
 * 保证刷新恢复后的画面与实时画面一致。
 *
 * 约定：所有更新返回新的对象/数组（不原地改旧引用），便于前端按引用做渲染优化。
 */
import type {
  AgentBlock, BgTaskItem, BgTaskType, Block, FileChange, ImageAttachmentMeta, NoticeBlock, PermissionBlock, ReviewTurn, SessionSnapshot, SnapshotPage, ToolBlock,
} from './types';
import { CRON_TOOLS, FILE_EDIT_TOOLS, MAIN_AGENT_ID } from './protocol';
import { parsePasteInput } from './paste';
import { isAttachmentPath } from './viz';

/** 每个会话的快问记录保留条数上限（只在内存里，不落盘） */
const QUICKCHAT_KEEP = 10;

export function createSnapshot(init: Pick<SessionSnapshot, 'sessionId' | 'workingDir' | 'agentMode' | 'permissionLevel'> & { mainModel?: string }): SessionSnapshot {
  return {
    ...init,
    seq: 0,
    state: 'idle',
    todos: [],
    blocks: [],
    turn: null,
  };
}

// ==================== 基础操作 ====================

function findBlock(blocks: Block[], pred: (b: Block) => boolean): Block | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (pred(b)) return b;
    if (b.kind === 'agent') {
      const inner = findBlock(b.blocks, pred);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** 在 blocks（含 agent 子块）中按谓词更新第一个（从后往前）匹配块，返回新数组；未命中返回原数组 */
function updateIn(blocks: Block[], pred: (b: Block) => boolean, fn: (b: Block) => Block): { blocks: Block[]; hit: boolean } {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (pred(b)) {
      const next = blocks.slice();
      next[i] = fn(b);
      return { blocks: next, hit: true };
    }
    if (b.kind === 'agent') {
      const r = updateIn(b.blocks, pred, fn);
      if (r.hit) {
        const next = blocks.slice();
        next[i] = { ...b, blocks: r.blocks };
        return { blocks: next, hit: true };
      }
    }
  }
  return { blocks, hit: false };
}

function updateBlock(snap: SessionSnapshot, pred: (b: Block) => boolean, fn: (b: Block) => Block): boolean {
  const r = updateIn(snap.blocks, pred, fn);
  if (r.hit) snap.blocks = r.blocks;
  return r.hit;
}

/** 追加块：agentId 非主代理时挂入对应子代理卡片，找不到则退回主流 */
function pushBlock(snap: SessionSnapshot, block: Block, agentId?: string) {
  if (agentId && agentId !== MAIN_AGENT_ID) {
    const hit = updateBlock(
      snap,
      b => b.kind === 'agent' && b.id === agentId,
      b => ({ ...(b as AgentBlock), blocks: [...(b as AgentBlock).blocks, block] }),
    );
    if (hit) return;
  }
  snap.blocks = [...snap.blocks, block];
}

/** 移除前端乐观回显的用户块：core 的正式输入事件到达即整体替换（会话内输入串行，不按 id 对齐） */
function dropPendingUser(snap: SessionSnapshot) {
  if (snap.blocks.some(b => b.kind === 'user' && b.pending)) {
    snap.blocks = snap.blocks.filter(b => !(b.kind === 'user' && b.pending));
  }
}

function notice(snap: SessionSnapshot, seq: number, noticeType: NoticeBlock['noticeType'], level: NoticeBlock['level'], text: string, detail?: string, agentId?: string) {
  pushBlock(snap, { kind: 'notice', id: `notice:${seq}`, ts: Date.now(), noticeType, level, text, detail }, agentId);
}

/** 统计增删行；新建文件的预览 hunk 只带前几行（lines 少于 newLines），按 newLines 计 */
export function countPatch(patch: any[] | undefined): { additions: number; removals: number } {
  let additions = 0, removals = 0;
  for (const h of patch || []) {
    let a = 0;
    for (const l of h.lines || []) {
      if (l.startsWith('+')) a++;
      else if (l.startsWith('-')) removals++;
    }
    additions += h.oldLines === 0 && typeof h.newLines === 'number' && h.newLines > a ? h.newLines : a;
  }
  return { additions, removals };
}

function mergeFileChange(snap: SessionSnapshot, toolName: string, title: string, content: any, cumulative?: any) {
  // `../` 开头的路径基于会话目录归一化为绝对路径（与工具行/文件面板显示一致，也避免同一文件两种写法重复计数）
  if (snap.workingDir && /^\.\.[\\/]/.test(title)) {
    const stack: string[] = [];
    for (const seg of `${snap.workingDir}/${title}`.split(/[\\/]+/)) {
      if (seg === '..') stack.pop(); else if (seg && seg !== '.') stack.push(seg);
    }
    title = (/^[a-zA-Z]:$/.test(stack[0]) ? '' : '/') + stack.join('/');
  }
  if (!snap.turn) snap.turn = { files: {} };
  const prev = snap.turn.files[title];

  // 服务端已整体重算的轮级总 diff：直接替换该文件条目（统计按净值重算），不做拼接
  const cum = cumulative && typeof cumulative === 'object' && Array.isArray(cumulative.patch) ? cumulative : null;
  if (cum) {
    const { additions, removals } = countPatch(cum.patch);
    const change: FileChange = {
      path: title, toolName, type: cum.type === 'new' ? 'new' : 'diff', additions, removals,
      patch: cum.patch, cumulative: true,
    };
    snap.turn = { ...snap.turn, files: { ...snap.turn.files, [title]: change } };
    return;
  }

  // 降级路径（无总 diff）：维持逐次拼接
  const diff = content && typeof content === 'object' && Array.isArray(content.patch) ? content : null;
  const { additions, removals } = countPatch(diff?.patch);
  // 新建文件预览被截断时带上省略提示（服务端补全成功后事件里已无 diffText）
  const diffText = (typeof diff?.diffText === 'string' && diff.diffText) || undefined;
  const change: FileChange = prev
    ? {
      ...prev,
      toolName,
      additions: prev.additions + additions,
      removals: prev.removals + removals,
      patch: [...prev.patch, ...(diff?.patch || [])],
      diffText: prev.diffText || diffText,
      cumulative: undefined,
    }
    : { path: title, toolName, type: diff?.type === 'new' ? 'new' : 'diff', additions, removals, patch: diff?.patch || [], diffText };
  snap.turn = { ...snap.turn, files: { ...snap.turn.files, [title]: change } };
}

function finishTurn(snap: SessionSnapshot, seq: number) {
  if (snap.turn) {
    const files = Object.values(snap.turn.files);
    if (files.length) {
      pushBlock(snap, { kind: 'file-changes', id: `files:${seq}`, ts: Date.now(), inputId: snap.turn.inputId, files });
    }
  }
  snap.turn = null;
}

function closeStreaming(snap: SessionSnapshot) {
  if (!snap.streamingId) return;
  const id = snap.streamingId;
  updateBlock(snap, b => b.kind === 'assistant' && b.id === id, b => ({ ...b, done: true } as Block));
  snap.streamingId = undefined;
}

/** 将块列表内未决交互卡片作废；skipRunningBgAgents=true 时跳过仍在运行的后台子代理（避免主对话中断/转 idle 卡死后台子代理） */
function markPendingVoided(blocks: Block[], now: number, skipRunningBgAgents: boolean): Block[] {
  return blocks.map(b => {
    if (b.kind === 'permission' && !b.resolved) return { ...b, resolved: '__interrupted', resolvedTs: now };
    if (b.kind === 'pick' && !b.answered) return { ...b, answered: true, resolved: null, resolvedTs: now };
    if (b.kind === 'plan-exit' && !b.resolved) return { ...b, resolved: '__interrupted', resolvedTs: now };
    if (b.kind === 'agent') {
      if (skipRunningBgAgents && b.background && b.status === 'running') return b;
      return { ...b, blocks: markPendingVoided(b.blocks, now, skipRunningBgAgents) };
    }
    return b;
  });
}

/** 中断/结束时把未决交互卡片作废；allAgents=true 仅用于服务重启/worker 退出等全部进程已死场景 */
function voidPending(snap: SessionSnapshot, allAgents = false) {
  snap.blocks = markPendingVoided(snap.blocks, Date.now(), !allAgents);
}

function normalizeBgTaskType(raw: unknown): BgTaskType {
  if (raw === 'SubAgent' || raw === 'MCPTool') return raw;
  return 'RunShell';
}

function upsertBgTask(snap: SessionSnapshot, data: any, now: number) {
  const taskId = String(data?.taskId || '');
  if (!taskId) return;
  const list = snap.bgTasks || [];
  const existing = list.find(t => t.taskId === taskId);
  const item: BgTaskItem = {
    taskId,
    type: normalizeBgTaskType(data?.type ?? existing?.type),
    command: String(data?.command ?? existing?.command ?? ''),
    ...(data?.agentType || existing?.agentType ? { agentType: String(data?.agentType ?? existing?.agentType) } : {}),
    ...(data?.progress !== undefined ? { progress: String(data.progress) } : existing?.progress !== undefined ? { progress: existing.progress } : {}),
    startTime: typeof data?.startTime === 'number' ? data.startTime : (existing?.startTime ?? now),
  };
  snap.bgTasks = existing
    ? list.map(t => t.taskId === taskId ? item : t)
    : [...list, item];
}

function updateBgTaskProgress(snap: SessionSnapshot, data: any) {
  const taskId = String(data?.taskId || '');
  if (!taskId || !snap.bgTasks?.length) return;
  if (!snap.bgTasks.some(t => t.taskId === taskId)) return;
  snap.bgTasks = snap.bgTasks.map(t => t.taskId === taskId ? { ...t, progress: String(data?.progress ?? '') } : t);
}

function removeBgTask(snap: SessionSnapshot, taskId: string) {
  if (!taskId || !snap.bgTasks?.length) return;
  const next = snap.bgTasks.filter(t => t.taskId !== taskId);
  snap.bgTasks = next.length > 0 ? next : undefined;
}

/**
 * 事件里的图片附件 → 气泡回显元数据（input:received 排队回显与 input:processing 共用）；path 是 core 带回的原图路径。
 * 有路径就只留路径：base64 只在这一帧里传一次，气泡、快照、回填都按路径读原图，进程里不再常驻一份。
 */
function toAttachmentMetas(raw: unknown): ImageAttachmentMeta[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((a: any) => ({
    media_type: a.media_type,
    ...(a.path ? { path: String(a.path) } : a.data ? { dataUrl: `data:${a.media_type};base64,${a.data}` } : {}),
  }));
}

// ==================== 事件应用 ====================

/**
 * 应用一条 core 事件。会**就地修改** snap 的顶层字段（blocks 数组本身按不可变方式替换）。
 * 调用方应先浅拷贝 snapshot 再传入（前端 store 里如此），服务端直接持有可变快照。
 */
/**
 * create_cron / del_cron 成功结果 → 定时任务卡片。
 * 工具 UI 结果无结构化字段，从 title/summary 解析：
 *   create: title=`<cron表达式>: <短标题>`，summary=`Scheduled <id> (<人话计划>)`
 *   delete: title=<id>
 */
function pushCronBlock(snap: SessionSnapshot, toolId: string, now: number, data: any): void {
  const title = String(data?.title || '');
  const summary = String(data?.summary || '');
  if (data?.toolName === 'create_cron') {
    const m = /^Scheduled\s+(\S+)\s*(?:\((.*)\))?/.exec(summary);
    if (!m) return;
    const colon = title.indexOf(': ');
    pushBlock(snap, { kind: 'cron', id: `cron:${toolId}`, ts: now, action: 'create', taskId: m[1], title: colon >= 0 ? title.slice(colon + 2) : undefined, schedule: m[2] || undefined });
  } else {
    const taskId = title.trim();
    if (!taskId) return;
    pushBlock(snap, { kind: 'cron', id: `cron:${toolId}`, ts: now, action: 'delete', taskId });
  }
}

export function applyEvent(snap: SessionSnapshot, event: string, data: any, seq: number): SessionSnapshot {
  snap.seq = seq;
  const now = Date.now();
  switch (event) {
    case 'session:ready':
      snap.historyLoaded = !!data?.historyLoaded;
      if (data?.usage) snap.usage = data.usage;
      if (Array.isArray(data?.todos) && data.todos.length) snap.todos = data.todos;
      if (Array.isArray(data?.projectInputHistory)) {
        snap.inputHistory = data.projectInputHistory.filter((x: unknown): x is string => typeof x === 'string' && !!x);
      }
      // 长期目标：worker 在 ready 事件上补了 core 侧当前目标（已把 running 降为 paused）；
      // 没带时沿用本地快照，但重开会话 core 不会自动续轮，本地的 running 也要降级
      if (data && 'goal' in data) snap.goal = data.goal ?? null;
      else if (snap.goal?.status === 'running') snap.goal = { ...snap.goal, status: 'paused' };
      // WebUI 侧有记录但 core 历史已过期（被上限清理）：提示将作为新对话继续
      if (!snap.historyLoaded && snap.blocks.some(b => b.kind === 'user')) {
        const last = snap.blocks[snap.blocks.length - 1];
        if (!(last?.kind === 'notice' && last.noticeType === 'history-expired')) {
          notice(snap, seq, 'history-expired', 'warn', '历史已过期，模型侧无上下文，将作为新对话继续');
        }
      }
      break;

    case 'state:update': {
      snap.state = data?.state === 'processing' ? 'processing' : 'idle';
      if (snap.state === 'processing' && snap.handoffBanner === 'show') {
        snap.handoffBanner = 'dismissed';
      }
      if (snap.state === 'idle') {
        closeStreaming(snap);
        finishTurn(snap, seq);
        voidPending(snap);
        // 未处理的排队输入直接移除：引擎中断/异常收尾时会丢弃队列，这些输入从未进入 core 历史，
        // 原地清标记会让它变成轮次开头把上一轮输出错归到它名下、还会挂上无效的回退/分支锚点；
        // 文字在 input:received 时已进 inputHistory，可用 ↑ 找回
        if (snap.blocks.some(b => b.kind === 'user' && b.queued)) {
          snap.blocks = snap.blocks.filter(b => !(b.kind === 'user' && b.queued));
        }
        // 逐个补全未收尾用户块的结束时间
        while (updateBlock(snap, b => b.kind === 'user' && !b.doneTs, b => ({ ...b, doneTs: now } as Block)));
        updateBlock(snap, b => b.kind === 'notice' && b.noticeType === 'plan-implement' && !b.doneTs, b => ({ ...b, doneTs: now } as Block));
      } else if (!snap.blocks.some(b =>
        (b.kind === 'user' && !b.queued && !b.injected && !b.doneTs) ||
        (b.kind === 'notice' && b.noticeType === 'plan-implement' && !b.doneTs))) {
        // 后台任务通知静默唤醒继续执行（无 input 事件、不开新轮）：重新打开最近的轮次开头，
        // 耗时按墙钟接着计——空闲间隙里后台子代理实际一直在运行，本轮最终收尾时再盖上总时长；
        // 轮内注入的气泡不是轮次开头，跳过
        updateBlock(snap,
          b => (b.kind === 'user' && !b.queued && !b.injected) || (b.kind === 'notice' && b.noticeType === 'plan-implement'),
          b => ({ ...b, doneTs: undefined } as Block));
      }
      break;
    }

    // 输入预测：空串表示"预计不回复"，统一落成 undefined；用户发送/会话重置后作废
    case 'input:predict':
      snap.predictedInput = data?.prediction || undefined;
      break;

    case 'input:received': {
      snap.predictedInput = undefined;
      dropPendingUser(snap);
      // originalInput 存在就用它（空串 = 只有粘贴附件没打字，气泡无文字、不进历史），缺省才退回完整 input
      const text = data?.originalInput ?? data?.input ?? '';
      // 排队输入的附件随此事件带来（原始未规范化），先回显缩略图；真正处理时 input:processing 用规范化后的覆盖
      const attachments = toAttachmentMetas(data?.attachments);
      // 超长粘贴转存的附件：从完整 input 的模板解析出路径与预览，气泡显示为粘贴芯片
      const pastes = parsePasteInput(String(data?.input ?? ''));
      pushBlock(snap, {
        kind: 'user', id: `user:${data?.inputId || seq}`, ts: now,
        inputId: data?.inputId, text, queued: !!data?.queued,
        ...(attachments ? { attachments } : {}),
        ...(pastes ? { pastes } : {}),
        ...(data?.source && data.source !== 'user' ? { source: data.source } : {}),
        ...(data?.goal ? { goal: data.goal } : {}),
      });
      // 同步进历史输入（倒序前插，与最新一条相同则不重复），供输入框 ↑↓ 切换
      if (text && snap.inputHistory?.[0] !== text) {
        snap.inputHistory = [text, ...(snap.inputHistory || [])].slice(0, 100);
      }
      break;
    }

    case 'input:processing': {
      snap.predictedInput = undefined;
      dropPendingUser(snap);
      const inputId = data?.inputId;
      const attachments = toAttachmentMetas(data?.attachments);
      // 目标标记以 processing 为准（received 时是排队预判）
      const src = { ...(data?.source && data.source !== 'user' ? { source: data.source } : {}), ...(data?.goal ? { goal: data.goal } : {}) };
      const idx = snap.blocks.findIndex(b => b.kind === 'user' && b.inputId === inputId);
      const cur = idx >= 0 ? snap.blocks[idx] as Extract<Block, { kind: 'user' }> : undefined;
      if (data?.injected) {
        // 轮内注入：输入被追加进当前轮的工具结果，模型在同一轮里接着跑——不是新一轮。
        // 不收尾旧轮（开头块继续计时、文件改动继续累计到同一张卡片），只把排队气泡搬到末尾（注入点）并打上标记，
        // 渲染时它归在运行轮的过程里，轮结束后随过程一起折叠。
        // 轮末接续（上一轮已给完答复才取队列）不带 injected，仍走下方排队分支另起新轮：上一轮的答复是完整结论，不能被折进去
        if (idx >= 0) snap.blocks = snap.blocks.filter((_, i) => i !== idx);
        // 正常都有排队块（input:received 先到）；找不到时按事件内容补一个
        const pastes = parsePasteInput(String(data?.input ?? ''));
        const base: Extract<Block, { kind: 'user' }> = cur ?? {
          kind: 'user', id: `user:${inputId || seq}`, ts: now, inputId,
          text: data?.originalInput ?? data?.input ?? '', ...(pastes ? { pastes } : {}),
        };
        // 排队回显的是原始附件，以此处规范化后的为准（同下方排队分支）
        const { attachments: _raw, queued: _queued, ...rest } = base;
        pushBlock(snap, { ...rest, ts: now, injected: true, ...src, ...(attachments?.length ? { attachments } : {}) } as Block);
        break;
      }
      if (cur?.queued) {
        // 排队输入真正开始处理：先把排队块摘出来，旧轮收尾（文件卡片落旧轮、开头块耗时定格在此刻），
        // 再把它搬到末尾并以此刻为计时起点开启新轮——排队期间旧轮产出的块不会被错归到新轮
        snap.blocks = snap.blocks.filter((_, i) => i !== idx);
        if (snap.turn && Object.keys(snap.turn.files).length) finishTurn(snap, seq);
        updateBlock(snap,
          b => (b.kind === 'user' && !b.queued && !b.doneTs) || (b.kind === 'notice' && b.noticeType === 'plan-implement' && !b.doneTs),
          b => ({ ...b, doneTs: now } as Block));
        // 排队回显的是原始附件，此处以规范化后的为准：全被过滤掉时也要清掉缩略图，气泡只显示模型真正收到的图
        const { attachments: _raw, ...rest } = cur;
        pushBlock(snap, { ...rest, ts: now, queued: false, ...src, ...(attachments?.length ? { attachments } : {}) } as Block);
      } else {
        const hit = updateBlock(snap, b => b.kind === 'user' && b.inputId === inputId, b => ({ ...b, queued: false, ...src, ...(attachments?.length ? { attachments } : {}) } as Block));
        if (!hit) {
          const pastes = parsePasteInput(String(data?.input ?? ''));
          pushBlock(snap, { kind: 'user', id: `user:${inputId || seq}`, ts: now, inputId, text: data?.originalInput ?? data?.input ?? '', attachments, ...(pastes ? { pastes } : {}), ...src });
        }
        // 新一轮：上一轮若未收尾（异常路径）先落文件卡片
        if (snap.turn && Object.keys(snap.turn.files).length) finishTurn(snap, seq);
      }
      snap.turn = { inputId, files: {} };
      break;
    }

    // 输入撤销：模型产出正文前被用户中断，这条输入在 core 历史里不存在了。移除它的气泡和本轮已流出的思考块，
    // 不出「已中断」提示；排队中的输入、通知等其他块保留。原文回填输入框由前端 store 在应用本事件前完成
    case 'input:retracted': {
      const inputId = data?.inputId;
      const idx = snap.blocks.findIndex(b => b.kind === 'user' && b.inputId === inputId);
      if (idx >= 0) {
        // 撤销只发生在本轮第一次模型请求，气泡之后的主代理回复块都属于这一轮
        snap.blocks = snap.blocks.filter((b, i) => i !== idx && !(i > idx && b.kind === 'assistant' && b.agentId === MAIN_AGENT_ID));
      }
      snap.streamingId = undefined;
      if (snap.turn?.inputId === inputId) snap.turn = null;
      snap.predictedInput = undefined;
      break;
    }

    case 'message:thinking:chunk':
    case 'message:text:chunk': {
      const id = String(data?.id ?? '');
      const delta = String(data?.delta ?? '');
      const field = event === 'message:text:chunk' ? 'text' : 'thinking';
      const hit = updateBlock(snap, b => b.kind === 'assistant' && b.id === id && !b.done, b => ({ ...b, [field]: (b as any)[field] + delta } as Block));
      if (!hit) {
        closeStreaming(snap);
        pushBlock(snap, { kind: 'assistant', id, ts: now, agentId: MAIN_AGENT_ID, thinking: field === 'thinking' ? delta : '', text: field === 'text' ? delta : '', done: false });
      }
      snap.streamingId = id;
      break;
    }

    case 'message:complete': {
      const id = String(data?.id ?? '');
      const agentId = data?.agentId || MAIN_AGENT_ID;
      const content = String(data?.content ?? '');
      const reasoning = String(data?.reasoning ?? '');
      const hit = agentId === MAIN_AGENT_ID && updateBlock(
        snap, b => b.kind === 'assistant' && b.id === id,
        b => ({ ...b, text: content || (b as any).text, thinking: reasoning || (b as any).thinking, done: true } as Block),
      );
      if (!hit && (content || reasoning)) {
        pushBlock(snap, { kind: 'assistant', id: agentId === MAIN_AGENT_ID ? id : `${agentId}:${id}`, ts: now, agentId, thinking: reasoning, text: content, done: true }, agentId);
      }
      if (agentId === MAIN_AGENT_ID && snap.streamingId === id) snap.streamingId = undefined;
      break;
    }

    case 'tool:permission:request': {
      const block: PermissionBlock = {
        kind: 'permission', id: String(data?.toolId ?? `perm:${seq}`), ts: now, agentId: data?.agentId || MAIN_AGENT_ID,
        toolName: data?.toolName, title: data?.title, content: data?.content, options: data?.options || {},
      };
      pushBlock(snap, block, block.agentId);
      break;
    }

    case 'tool:permission:auto':
      notice(snap, seq, 'auto-permission', 'info', data?.content || '已由模型安全判断自动放行', data?.toolName, data?.agentId);
      break;

    case 'tool:execution:chunk': {
      const toolId = String(data?.toolId ?? '');
      const delta = typeof data?.content === 'string' ? data.content : JSON.stringify(data?.content ?? '');
      const hit = updateBlock(snap, b => b.kind === 'tool' && b.id === toolId, b => ({ ...b, output: ((b as ToolBlock).output || '') + delta } as Block));
      if (!hit) {
        pushBlock(snap, {
          kind: 'tool', id: toolId, ts: now, agentId: data?.agentId || MAIN_AGENT_ID, toolName: data?.toolName,
          title: data?.title || data?.toolName, summary: data?.summary, output: delta, status: 'running',
        }, data?.agentId);
      }
      break;
    }

    case 'tool:execution:complete': {
      const toolId = String(data?.toolId ?? `tool:${seq}`);
      const patch = { title: data?.title || data?.toolName, summary: data?.summary, content: data?.content, status: 'done' as const, ...(data?.interrupted === true ? { interrupted: true } : {}) };
      const hit = updateBlock(snap, b => b.kind === 'tool' && b.id === toolId, b => ({ ...b, ...patch } as Block));
      if (!hit) {
        pushBlock(snap, { kind: 'tool', id: toolId, ts: now, agentId: data?.agentId || MAIN_AGENT_ID, toolName: data?.toolName, ...patch }, data?.agentId);
      }
      if (FILE_EDIT_TOOLS.has(data?.toolName)) mergeFileChange(snap, data.toolName, data?.title || '', data?.content, data?.cumulative);
      if (CRON_TOOLS.has(data?.toolName)) pushCronBlock(snap, toolId, now, data);
      break;
    }

    case 'tool:execution:error': {
      const toolId = String(data?.toolId ?? `toolerr:${seq}`);
      const patch = { title: data?.title || data?.toolName, content: data?.content, status: 'error' as const, input: data?.input };
      const hit = updateBlock(snap, b => b.kind === 'tool' && b.id === toolId, b => ({ ...b, ...patch } as Block));
      if (!hit) {
        pushBlock(snap, { kind: 'tool', id: toolId, ts: now, agentId: data?.agentId || MAIN_AGENT_ID, toolName: data?.toolName, ...patch }, data?.agentId);
      }
      break;
    }

    case 'task:agent:start': {
      pushBlock(snap, {
        kind: 'agent', id: String(data?.taskId), ts: now, agentType: data?.agent_type || '', title: data?.title || '',
        instructions: data?.instructions || '', ...(data?.background ? { background: true } : {}), status: 'running', blocks: [],
      });
      break;
    }

    case 'task:agent:end': {
      const taskId = String(data?.taskId);
      updateBlock(snap, b => b.kind === 'agent' && b.id === taskId, b => {
        const ab = b as AgentBlock;
        return { ...ab, status: data?.status || 'completed', result: data?.content, blocks: markPendingVoided(ab.blocks, now, false) };
      });
      break;
    }

    case 'task:start': {
      upsertBgTask(snap, data, now);
      break;
    }

    case 'task:transfer': {
      // 前台子代理转为后台：同步标记对应 AgentBlock，并登记到运行中后台任务列表
      if (data?.taskId) {
        const taskId = String(data.taskId);
        updateBlock(snap, b => b.kind === 'agent' && b.id === taskId, b => ({ ...b, background: true } as Block));
        upsertBgTask(snap, data, now);
      }
      break;
    }

    case 'task:progress': {
      updateBgTaskProgress(snap, data);
      break;
    }

    case 'task:end': {
      if (data?.taskId) removeBgTask(snap, String(data.taskId));
      // 渲染成工具行同款的一行并可并入工具组，文案由前端按 taskStatus 翻译
      const taskStatus = data?.status === 'failed' ? 'failed' : data?.status === 'killed' ? 'killed' : 'completed';
      pushBlock(snap, { kind: 'notice', id: `notice:${seq}`, ts: Date.now(), noticeType: 'bg-task', level: taskStatus === 'failed' ? 'warn' : 'info', text: String(data?.summary || ''), taskStatus });
      break;
    }

    case 'todos:update': {
      const todos = Array.isArray(data) ? data : [];
      snap.todos = todos;
      // 同一轮内原地更新（最后一个轮次开头 user 块之后的 todos 块；轮内注入的气泡不算轮次边界）
      let idx = -1;
      for (let i = snap.blocks.length - 1; i >= 0; i--) {
        const b = snap.blocks[i];
        if (b.kind === 'user' && !b.injected) break;
        if (b.kind === 'todos') { idx = i; break; }
      }
      if (idx >= 0) {
        const next = snap.blocks.slice();
        next[idx] = { ...(next[idx] as any), todos };
        snap.blocks = next;
      } else {
        pushBlock(snap, { kind: 'todos', id: `todos:${seq}`, ts: now, todos });
      }
      break;
    }

    case 'pick:option:request':
      pushBlock(snap, {
        kind: 'pick', id: `pick:${seq}`, ts: now, agentId: data?.agentId || MAIN_AGENT_ID,
        questions: data?.questions || [], intro: data?.intro, estimatedTime: data?.estimatedTime,
      }, data?.agentId);
      break;

    case 'plan:exit:request':
      pushBlock(snap, {
        kind: 'plan-exit', id: `plan:${seq}`, ts: now, agentId: data?.agentId || MAIN_AGENT_ID,
        planFilePath: data?.planFilePath || '', planContent: data?.planContent || '', options: data?.options || {},
      }, data?.agentId);
      break;

    case 'plan:implement':
      // clearContextAndStart 会在 core 侧重建模型上下文；消息流也从实施计划重新开始，
      // 保证实时画面和服务端落盘快照都不再保留 Plan 阶段的旧块。
      snap.blocks = [];
      snap.todos = [];
      snap.turn = null;
      snap.streamingId = undefined;
      notice(snap, seq, 'plan-implement', 'info', `已清理上下文，开始实施计划：${data?.planFilePath || ''}`, data?.planContent);
      break;

    case 'compact:exec':
      notice(snap, seq, 'compact', 'info',
        data?.mode === 'failed' ? `上下文压缩失败：${data?.errMsg || ''}` : '上下文已压缩');
      break;
    case 'compact:micro':
      notice(snap, seq, 'compact-micro', 'info', `已清理 ${data?.clearedCount ?? 0} 条旧工具结果（约省 ${data?.estimatedSavedTokens ?? 0} tokens）`);
      break;

    case 'conversation:usage':
      if (data?.usage) snap.usage = data.usage;
      break;

    case 'permissionLevel:update':
      if (data?.level) snap.permissionLevel = data.level;
      break;

    case 'model:update':
      if (typeof data?.modelName === 'string') snap.mainModel = data.modelName || undefined;
      break;

    case 'session:error':
      notice(snap, seq, 'error', 'error', data?.error?.message || data?.type || '会话出错', data?.error?.code);
      break;

    case 'session:interrupted': {
      const agentId = data?.agentId || MAIN_AGENT_ID;
      if (agentId !== MAIN_AGENT_ID) {
        updateBlock(snap, b => b.kind === 'agent' && b.id === agentId, b => {
          const ab = b as AgentBlock;
          return { ...ab, status: 'interrupted', result: data?.content, blocks: markPendingVoided(ab.blocks, now, false) };
        });
      } else {
        closeStreaming(snap);
        const workerExited = data?.workerExited === true;
        voidPending(snap, workerExited);
        if (workerExited) snap.bgTasks = undefined;
        snap.predictedInput = undefined;
        notice(snap, seq, 'interrupted', 'warn', data?.content || '已中断');
      }
      break;
    }

    case 'session:cleared':
      snap.blocks = [];
      snap.todos = [];
      snap.turn = null;
      snap.streamingId = undefined;
      snap.predictedInput = undefined;
      snap.usage = undefined;
      snap.handoffBanner = undefined;
      snap.goal = null;
      snap.bgTasks = undefined;
      notice(snap, seq, 'cleared', 'info', '会话已清空');
      break;

    case 'handoff:banner':
      snap.handoffBanner = data?.status === 'show' ? 'show' : data?.status === 'dismissed' ? 'dismissed' : undefined;
      break;

    // 长期目标：所有 reason 都同步快照（status 回显也带完整对象），状态条按快照渲染，提示由前端按 reason 弹 toast；
    // 只有达成落一个不渲染的 goal-achieved 块到本轮，轮末操作行据此标「目标已达成」（text 为 summary），随快照持久化、随回滚一起撤掉
    case 'goal:update':
      snap.goal = data?.goal ?? null;
      if (data?.reason === 'completed') notice(snap, seq, 'goal-achieved', 'info', String(data?.goal?.summary ?? ''));
      break;

    case 'hook:notice': {
      const kind = data?.kind;
      notice(snap, seq, 'hook', kind === 'systemMessage' ? 'info' : 'warn',
        `${kind === 'blocked' ? '输入被 hook 拦截：' : ''}${data?.message || ''}`, data?.hookEvent);
      break;
    }

    case 'quickchat:response': {
      // 旁路问答：不进消息流，累积到 quickchats 供右侧「快问」标签渲染；空问题提示用法
      const question = String(data?.question || '');
      if (!question) { notice(snap, seq, 'info', 'info', '用法：/quickchat 问题'); break; }
      // 只留最近 QUICKCHAT_KEEP 条，超出的最早记录退场
      snap.quickchats = [...(snap.quickchats || []), { question, content: String(data?.content || ''), seq, ts: now }].slice(-QUICKCHAT_KEEP);
      break;
    }

    default:
      // topic:update / file:reference 等不改变消息流
      break;
  }
  return snap;
}

// ==================== 本地动作（应答后立即标记，两端一致）====================

export type LocalAction =
  | { type: 'permission'; toolId: string; selected: string }
  | { type: 'pick'; id: string; answers: string | null }
  | { type: 'plan-exit'; id: string; selected: string }
  | { type: 'agentMode'; mode: SessionSnapshot['agentMode'] }
  | { type: 'permissionLevel'; level: SessionSnapshot['permissionLevel'] }
  | { type: 'mainModel'; modelName?: string }
  | { type: 'handoffBanner'; status?: 'show' | 'dismissed' }
  /** 回车即回显用户气泡（仅前端）：input/originalInput 与发给 core 的一致，附件为原始图片 */
  | { type: 'user-pending'; id: string; input: string; originalInput?: string; attachments?: Array<{ media_type: string; data: string }> }
  /** 撤掉乐观回显：发送失败且草稿可还回，或应答已到但 core 未发输入事件（如 /quickchat）的兜底 */
  | { type: 'user-pending-clear'; id: string }
  /** 发送失败但用户已在编辑新草稿：气泡留着标记失败，不动草稿 */
  | { type: 'user-pending-failed'; id: string };

export function applyLocal(snap: SessionSnapshot, action: LocalAction): SessionSnapshot {
  switch (action.type) {
    case 'user-pending': {
      const attachments = toAttachmentMetas(action.attachments);
      const pastes = parsePasteInput(action.input);
      pushBlock(snap, {
        kind: 'user', id: action.id, ts: Date.now(), pending: true,
        text: action.originalInput ?? action.input,
        ...(attachments ? { attachments } : {}),
        ...(pastes ? { pastes } : {}),
      });
      break;
    }
    case 'user-pending-clear':
      snap.blocks = snap.blocks.filter(b => !(b.kind === 'user' && b.pending && b.id === action.id));
      break;
    case 'user-pending-failed':
      updateBlock(snap, b => b.kind === 'user' && !!b.pending && b.id === action.id, b => ({ ...b, failed: true } as Block));
      break;
    case 'permission':
      updateBlock(snap, b => b.kind === 'permission' && b.id === action.toolId, b => ({ ...b, resolved: action.selected, resolvedTs: Date.now() } as Block));
      break;
    case 'pick':
      updateBlock(snap, b => b.kind === 'pick' && b.id === action.id, b => ({ ...b, answered: true, resolved: action.answers, resolvedTs: Date.now() } as Block));
      break;
    case 'plan-exit':
      updateBlock(snap, b => b.kind === 'plan-exit' && b.id === action.id, b => ({ ...b, resolved: action.selected, resolvedTs: Date.now() } as Block));
      break;
    case 'agentMode':
      snap.agentMode = action.mode;
      break;
    case 'permissionLevel':
      snap.permissionLevel = action.level;
      break;
    case 'mainModel':
      snap.mainModel = action.modelName || undefined;
      break;
    case 'handoffBanner':
      snap.handoffBanner = action.status;
      break;
  }
  return snap;
}

// ==================== 派生 ====================

/** 递归收集给定块列表中未决的权限确认/快速确认/计划退出块（含嵌套子代理） */
export function pendingIn(blocks: Block[]): Block[] {
  const out: Block[] = [];
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b.kind === 'permission' && !b.resolved) out.push(b);
      else if (b.kind === 'pick' && !b.answered) out.push(b);
      else if (b.kind === 'plan-exit' && !b.resolved) out.push(b);
      else if (b.kind === 'agent') walk(b.blocks);
    }
  };
  walk(blocks);
  return out;
}

export function pendingBlocks(snap: SessionSnapshot): Block[] {
  return pendingIn(snap.blocks);
}

/** 已完成的用户等待总时长（毫秒）：递归累加（含 agent 子块）所有已应答交互块的 resolvedTs - ts。
 *  未应答的块不计入（由调用方用 pausedAt 定格处理）；历史快照缺 resolvedTs 时按 0 计。 */
export function waitedMsIn(blocks: Block[]): number {
  let ms = 0;
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if ((b.kind === 'permission' || b.kind === 'pick' || b.kind === 'plan-exit') && b.resolvedTs) ms += Math.max(0, b.resolvedTs - b.ts);
      else if (b.kind === 'agent') walk(b.blocks);
    }
  };
  walk(blocks);
  return ms;
}

export function firstUserText(snap: SessionSnapshot): string | undefined {
  const b = findBlock(snap.blocks, x => x.kind === 'user');
  // findBlock 从后往前，这里需要第一个
  const first = snap.blocks.find(x => x.kind === 'user') || b;
  return first && first.kind === 'user' ? first.text : undefined;
}

// ==================== 分页 ====================

/** 轮次边界：用户输入（轮内注入不算）、计划实施后的合成开头、分支起点 */
function isPageBoundary(b: Block): boolean {
  return (b.kind === 'user' && !b.injected) || (b.kind === 'notice' && b.noticeType === 'plan-implement') || b.kind === 'branch-origin';
}

/**
 * 按轮边界切一页快照：从 before 之前（缺省为末尾）往前取轮。
 * 尽量不越过 maxBytes / maxTurns；一轮自身就超预算时单独成页，保证一页至少带走一轮。
 * 轮次不跨页切分——前端按轮分组、轮次导航、审阅都依赖完整的轮。
 */
export function snapshotPage(
  blocks: Block[],
  opts: { before?: string; maxBytes?: number; maxTurns?: number } = {},
): { blocks: Block[]; page: SnapshotPage } {
  const maxBytes = opts.maxBytes ?? 400 * 1024;
  const maxTurns = opts.maxTurns ?? 10;
  let end = blocks.length;
  if (opts.before) {
    const i = blocks.findIndex(b => b.id === opts.before);
    // 游标已不存在（块被撤销/清空）：返回空页让前端停止翻页，避免把尾部页当成历史重复拼
    if (i <= 0) return { blocks: [], page: { hasMore: false } };
    end = i;
  }
  // 每一轮的起始下标；没有开头块的前置块并入第一轮
  const starts: number[] = [];
  for (let i = 0; i < end; i++) if (isPageBoundary(blocks[i])) starts.push(i);
  if (starts[0] !== 0) starts.unshift(0);

  let from = end, bytes = 0, turns = 0;
  for (let t = starts.length - 1; t >= 0 && starts[t] < end; t--) {
    const s = starts[t];
    const e = Math.min(t + 1 < starts.length ? starts[t + 1] : blocks.length, end);
    let size = 0;
    for (let i = s; i < e; i++) size += JSON.stringify(blocks[i]).length;
    // 已有一轮兜底后就不再超预算/超轮数（单轮过大时独自成页）
    if (turns > 0 && (bytes + size > maxBytes || turns >= maxTurns)) break;
    bytes += size;
    turns++;
    from = s;
  }
  return { blocks: blocks.slice(from, end), page: { hasMore: from > 0, ...(from > 0 ? { oldestBlockId: blocks[from]?.id } : {}) } };
}

/** 审阅索引：全部轮次的文件改动（宿主 attachments 目录下的产物不算），轮次号从会话开头稳定编号 */
export function reviewTurns(blocks: Block[]): ReviewTurn[] {
  const out: ReviewTurn[] = [];
  const summaries = new Map<string, string>();
  for (const b of blocks) {
    if (b.kind === 'user' && b.inputId && !summaries.has(b.inputId)) summaries.set(b.inputId, String(b.text || '').split('\n')[0].trim());
    else if (b.kind === 'file-changes') {
      const files = b.files.filter(f => !isAttachmentPath(f.path));
      if (!files.length) continue;
      const summary = b.inputId ? summaries.get(b.inputId) : undefined;
      out.push({ id: b.id, n: out.length + 1, ts: b.ts, ...(b.inputId ? { inputId: b.inputId } : {}), ...(summary ? { summary } : {}), files });
    }
  }
  return out;
}
