import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { spawn } from 'child_process'
import type Anthropic from '@anthropic-ai/sdk'
import { logInfo, logError, logWarn } from '../util/log'
import { getEventBus } from '../events/EventSystem'
import type { TaskProgressData } from '../events/types'
import { TaskRecord, TaskListItem, TimeoutTransferContext } from '../types/task'
import { MAX_OUTPUT_BYTES, TASK_OUTPUT_DIR, ensureTaskDir, getShellForSpawn, getDetachedSpawnOptions, killProcess } from '../util/process'
import { SessionNotifyRegistry, NotifyCallback } from '../util/notifyRegistry'
import { readInitialCwd } from '../util/cwd'
import { getEffectiveEnv } from '../services/settings/settingsLoader'

/**
 * 从 offset 起读文件新增内容；文件比 offset 短（被截断或替换）时从头读。
 * 只读增量：长任务每轮轮询不再把整个输出文件读进内存。
 */
function readAppended(file: string, offset: number): { text: string; offset: number } | null {
  let fd: number
  try { fd = fs.openSync(file, 'r') } catch { return null }
  try {
    const size = fs.fstatSync(fd).size
    const from = size < offset ? 0 : offset
    if (size === from) return { text: '', offset: from }
    const buf = Buffer.allocUnsafe(size - from)
    let read = 0
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, from + read)
      if (n === 0) break
      read += n
    }
    return { text: buf.subarray(0, read).toString('utf8'), offset: from + read }
  } finally { fs.closeSync(fd) }
}

const OUTPUT_READ_BYTES = 256 * 1024

function readAt(fd: number, start: number, bytes: number): string {
  const buf = Buffer.allocUnsafe(bytes)
  let read = 0
  while (read < bytes) {
    const n = fs.readSync(fd, buf, read, bytes - read, start + read)
    if (n === 0) break
    read += n
  }
  return buf.subarray(0, read).toString('utf8')
}

/**
 * 已结束任务的输出只取首尾各 256KB：调用方本来就只保留首尾若干行，
 * 把整份文件（可能上百 MB 的构建日志）读进内存换不来更多内容。
 */
function readHeadTail(file: string): string {
  let fd: number
  try { fd = fs.openSync(file, 'r') } catch { return '' }
  try {
    const size = fs.fstatSync(fd).size
    if (size <= OUTPUT_READ_BYTES * 2) return fs.readFileSync(file, 'utf8')
    const head = readAt(fd, 0, OUTPUT_READ_BYTES)
    const tail = readAt(fd, size - OUTPUT_READ_BYTES, OUTPUT_READ_BYTES)
    return `${head}\n... [middle omitted, ${size} bytes total] ...\n${tail}`
  } finally { fs.closeSync(fd) }
}

export class TaskManager {
  private static MAX_FINISHED_TASKS = 50
  private static MAX_RUNNING_TASKS = 5
  private static PROGRESS_THROTTLE_MS = 200
  private tasks = new Map<string, TaskRecord>()
  private watchers = new Map<string, Set<(delta: string) => void>>()
  /** 按 sessionId 注册的通知回调，后台任务完成时通知归属会话 */
  private notifyRegistry = new SessionNotifyRegistry()

  setNotifyCallback(sessionId: string, cb: NotifyCallback) {
    this.notifyRegistry.set(sessionId, cb)
  }

  removeNotifyCallback(sessionId: string) {
    this.notifyRegistry.remove(sessionId)
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId)
  }

  getTasks(): TaskRecord[] {
    return Array.from(this.tasks.values())
  }

  getTaskList(sessionId?: string): TaskListItem[] {
    return Array.from(this.tasks.values())
      .filter(t => !t.foreground)
      .filter(t => !sessionId || t.sessionId === sessionId)
      .map(t => ({
        taskId: t.taskId,
        pid: t.pid,
        filepath: t.filepath,
        status: t.status,
        type: t.type,
        command: t.command,
        agentType: t.agentType,
        ...(t.progress !== undefined ? { progress: t.progress } : {}),
        foreground: t.foreground,
        startTime: t.startTime,
        endTime: t.endTime,
      }))
  }

  getRunningTasks(): TaskRecord[] {
    return Array.from(this.tasks.values()).filter(t => t.status === 'running')
  }

  /**
   * 统计指定会话正在运行的任务数
   * 后台任务限额按会话独立计算，避免某个会话占满名额导致其他会话无法启动任务
   */
  private _countRunning(sessionId?: string): number {
    let count = 0
    for (const t of this.tasks.values()) {
      if (t.status === 'running' && t.sessionId === sessionId) count++
    }
    return count
  }

  /** 当前会话是否还有空闲的后台任务名额 */
  hasCapacity(sessionId?: string): boolean {
    return this._countRunning(sessionId) < TaskManager.MAX_RUNNING_TASKS
  }

  /**
   * 获取任务输出：运行中任务返回内存缓存，已结束任务若有落盘文件则从文件读首尾
   * 落盘类任务结束后内存中的 output 会被清空以释放内存；MCPTool 不落盘，保留在内存（上限 MAX_OUTPUT_BYTES）
   */
  getTaskOutput(taskId: string): string {
    const record = this.tasks.get(taskId)
    if (!record) return ''
    if (record.output) return record.output
    return record.filepath ? readHeadTail(record.filepath) : ''
  }

  /**
   * 订阅任务的流式输出（UI 打开任务详情面板时调用）
   * 立即补发已有输出，后续增量实时推送
   */
  watchTask(taskId: string, onDelta: (delta: string) => void): () => void {
    if (!this.watchers.has(taskId)) {
      this.watchers.set(taskId, new Set())
    }
    this.watchers.get(taskId)!.add(onDelta)

    // 补发已有输出（运行中走内存，已结束从输出文件读取）
    const existing = this.getTaskOutput(taskId)
    if (existing) {
      onDelta(existing)
    }

    return () => {
      this.watchers.get(taskId)?.delete(onDelta)
    }
  }

  /**
   * 为 background=true 的命令 spawn 独立进程
   */
  spawnRunShellTask(
    command: string,
    toolUseId: string,
    agentContext: any,
  ): { taskId: string; filepath: string } {
    if (this._countRunning(agentContext?.sessionId) >= TaskManager.MAX_RUNNING_TASKS) {
      throw new Error(`Maximum number of running background tasks (${TaskManager.MAX_RUNNING_TASKS}) reached for this session. Stop or wait for existing tasks to complete before starting new ones.`)
    }
    ensureTaskDir()
    const taskId = crypto.randomBytes(4).toString('hex')
    const filepath = path.join(TASK_OUTPUT_DIR, `${taskId}.output`)

    // 初始化输出文件
    fs.writeFileSync(filepath, '')

    const record: TaskRecord = {
      taskId,
      sessionId: agentContext?.sessionId,
      type: 'RunShell',
      command,
      toolUseId,
      filepath,
      status: 'running',
      output: '',
      startTime: Date.now(),
    }
    this.tasks.set(taskId, record)

    const { bin, args } = getShellForSpawn()
    const childProcess = spawn(bin, [...args, command], {
      cwd: readInitialCwd(),
      env: getEffectiveEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      // 独占进程组，stopTask 时整组回收（npm run dev 之类再起的子进程不残留）
      ...getDetachedSpawnOptions(),
    })
    record._process = childProcess
    record.pid = childProcess.pid

    logInfo(`[TaskManager] spawnRunShellTask taskId=${taskId} pid=${childProcess.pid} command=${command}`)

    // emit task:start
    getEventBus().emit('task:start', { taskId, pid: childProcess.pid, command, filepath, status: record.status, type: 'RunShell' }, record.sessionId)

    const appendChunk = (chunk: string) => {
      record.output += chunk
      // 限制内存上限
      if (record.output.length > MAX_OUTPUT_BYTES) {
        record.output = record.output.slice(-MAX_OUTPUT_BYTES)
      }
      try {
        fs.appendFileSync(filepath, chunk)
      } catch (e) {
        logWarn(`[TaskManager] appendFileSync 失败: ${e}`)
      }
      this._notifyWatchers(taskId, chunk)
    }

    childProcess.stdout?.on('data', (data: Buffer) => appendChunk(data.toString()))
    childProcess.stderr?.on('data', (data: Buffer) => appendChunk(data.toString()))

    childProcess.on('exit', (code) => {
      const exitCode = code ?? 1
      logInfo(`[TaskManager] task ${taskId} exited with code ${exitCode}`)
      this._finishTask(record, exitCode)
    })

    childProcess.on('error', (error) => {
      logError(`[TaskManager] task ${taskId} process error: ${error}`)
      appendChunk(`\n[Process error: ${error.message}]`)
      this._finishTask(record, 1)
    })

    return { taskId, filepath }
  }

  /**
   * 接管超时的持久 shell 进程
   */
  takeoverTask(
    ctx: TimeoutTransferContext,
    command: string,
    toolUseId: string,
    agentContext: any,
  ): { taskId: string; filepath: string } {
    if (this._countRunning(agentContext?.sessionId) >= TaskManager.MAX_RUNNING_TASKS) {
      killProcess(ctx.shellProcess)
      throw new Error(`Maximum number of running background tasks (${TaskManager.MAX_RUNNING_TASKS}) reached for this session. Cannot transfer timed-out command to background.`)
    }
    ensureTaskDir()
    const taskId = crypto.randomBytes(4).toString('hex')
    const filepath = path.join(TASK_OUTPUT_DIR, `${taskId}.output`)

    // 将超时前的部分输出写入文件
    fs.writeFileSync(filepath, ctx.partialOutput)

    const record: TaskRecord = {
      taskId,
      sessionId: agentContext?.sessionId,
      type: 'RunShell',
      command,
      toolUseId,
      filepath,
      status: 'running',
      output: ctx.partialOutput,
      _shellProcess: ctx.shellProcess,
      startTime: Date.now(),
    }
    this.tasks.set(taskId, record)

    const takeoverPid = ctx.shellProcess.pid
    record.pid = takeoverPid

    logInfo(`[TaskManager] takeoverTask taskId=${taskId} pid=${takeoverPid} command=${command}`)
    getEventBus().emit('task:start', { taskId, pid: takeoverPid, command, filepath, status: record.status, type: 'RunShell' }, record.sessionId)

    // 记录已从 shell 临时文件读到的字节偏移；filepath 里已有超时前的部分输出
    let stdoutOffset = fs.statSync(filepath).size
    let stderrOffset = 0

    // 把新增输出写进任务文件并通知观察者，返回新的读取偏移
    const drain = (file: string, offset: number): number => {
      const chunk = readAppended(file, offset)
      if (!chunk || chunk.text.length === 0) return chunk ? chunk.offset : offset
      record.output += chunk.text
      if (record.output.length > MAX_OUTPUT_BYTES) {
        record.output = record.output.slice(-MAX_OUTPUT_BYTES)
      }
      try {
        fs.appendFileSync(filepath, chunk.text)
      } catch {}
      this._notifyWatchers(taskId, chunk.text)
      return chunk.offset
    }

    const pollTimer = setInterval(() => {
      try {
        // 检查 shell 进程是否已退出（异常退出）
        const shellExited = ctx.shellProcess.exitCode !== null

        // 读取 stdout / stderr 增量
        stdoutOffset = drain(ctx.stdoutFile, stdoutOffset)
        stderrOffset = drain(ctx.stderrFile, stderrOffset)

        // 检查 statusFile：命令正常完成
        if (fs.existsSync(ctx.statusFile) && fs.statSync(ctx.statusFile).size > 0) {
          const exitCodeStr = fs.readFileSync(ctx.statusFile, 'utf8').trim()
          const exitCode = Number(exitCodeStr) || 0

          // 先读完最终输出（防止 shell exit handler 删文件后读到空）
          stdoutOffset = drain(ctx.stdoutFile, stdoutOffset)
          stderrOffset = drain(ctx.stderrFile, stderrOffset)

          clearInterval(pollTimer)
          record._pollTimer = undefined

          // kill 旧 shell
          killProcess(ctx.shellProcess)

          this._finishTask(record, exitCode)
          return
        }

        // shell 异常退出且没有 statusFile → 失败
        if (shellExited) {
          clearInterval(pollTimer)
          record._pollTimer = undefined
          this._finishTask(record, ctx.shellProcess.exitCode ?? 1)
          return
        }
      } catch (error) {
        logWarn(`[TaskManager] takeoverTask poll error: ${error}`)
      }
    }, 200)

    record._pollTimer = pollTimer

    return { taskId, filepath }
  }

  /**
   * 注册前台 Agent 任务（不启动独立执行，仅创建 record 用于转后台）
   */
  registerForegroundAgent(
    taskId: string,
    sessionId: string,
    description: string,
    toolUseId: string,
    abortController: AbortController,
    unlinkAbort: () => void,
    agentType?: string,
  ): void {
    ensureTaskDir()
    const filepath = path.join(TASK_OUTPUT_DIR, `${taskId}.output`)
    fs.writeFileSync(filepath, '')

    const record: TaskRecord = {
      taskId,
      sessionId,
      type: 'SubAgent',
      command: description,
      toolUseId,
      filepath,
      status: 'running',
      output: '',
      foreground: true,
      _abortController: abortController,
      _unlinkAbort: unlinkAbort,
      startTime: Date.now(),
      agentType,
    }
    this.tasks.set(taskId, record)
    logInfo(`[TaskManager] registerForegroundAgent taskId=${taskId} description=${description}`)
  }

  /**
   * 设置前台 agent 的转后台 resolve 回调
   */
  setTransferResolve(taskId: string, resolve: () => void): void {
    const record = this.tasks.get(taskId)
    if (record) {
      record._transferResolve = resolve
    }
  }

  /**
   * 将指定前台 agent 转为后台运行
   * 1. 解除子AC与主AC的联动
   * 2. resolve transferSignal，让 Agent.ts 的 Promise.race 立刻返回
   * 3. 标记 foreground=false
   */
  transferToBackground(taskId: string): boolean {
    const record = this.tasks.get(taskId)
    if (!record || !record.foreground || record.status !== 'running') {
      return false
    }

    // 解除与主AC的联动
    if (record._unlinkAbort) {
      record._unlinkAbort()
      record._unlinkAbort = undefined
    }

    // 标记为后台
    record.foreground = false

    // 触发 transferSignal，让 Promise.race 立刻返回
    if (record._transferResolve) {
      record._transferResolve()
      record._transferResolve = undefined
    }

    logInfo(`[TaskManager] transferToBackground taskId=${taskId}`)
    getEventBus().emit('task:transfer', {
      taskId,
      command: record.command,
      filepath: record.filepath,
      status: record.status,
      type: record.type,
      agentType: record.agentType,
    }, record.sessionId)

    return true
  }

  /**
   * 将所有前台 agent 转为后台（可按会话过滤）
   */
  transferAllForeground(sessionId?: string): string[] {
    const transferred: string[] = []
    for (const record of this.tasks.values()) {
      if (sessionId && record.sessionId !== sessionId) continue
      if (record.foreground && record.status === 'running') {
        if (this.transferToBackground(record.taskId)) {
          transferred.push(record.taskId)
        }
      }
    }
    return transferred
  }

  /**
   * 完结 Agent 任务记录（供 Agent.ts 在前台/转后台完成时调用）
   */
  finalizeTask(
    taskId: string,
    exitCode: number,
    output?: string,
    usage?: { totalTokens: number; toolUses: number; durationMs: number },
  ): void {
    const record = this.tasks.get(taskId)
    if (!record || record.status !== 'running') return
    if (output !== undefined) record.output = output
    if (usage) record.usage = usage
    this._finishTask(record, exitCode)
  }

  /**
   * 为后台 Agent 创建任务记录并异步执行
   */
  spawnAgentTask(
    taskId: string,
    sessionId: string,
    description: string,
    toolUseId: string,
    executeFn: (abortController: AbortController) => Promise<string | { result: string; usage?: { totalTokens: number; toolUses: number; durationMs: number } }>,
    agentType?: string,
  ): { taskId: string; filepath: string } {
    if (this._countRunning(sessionId) >= TaskManager.MAX_RUNNING_TASKS) {
      throw new Error(`Maximum number of running background tasks (${TaskManager.MAX_RUNNING_TASKS}) reached for this session. Stop or wait for existing tasks to complete before starting new ones.`)
    }
    ensureTaskDir()
    const filepath = path.join(TASK_OUTPUT_DIR, `${taskId}.output`)
    fs.writeFileSync(filepath, '')

    const abortController = new AbortController()

    const record: TaskRecord = {
      taskId,
      sessionId,
      type: 'SubAgent',
      command: description,
      toolUseId,
      filepath,
      status: 'running',
      output: '',
      _abortController: abortController,
      startTime: Date.now(),
      agentType,
    }
    this.tasks.set(taskId, record)

    logInfo(`[TaskManager] spawnAgentTask taskId=${taskId} description=${description}`)
    getEventBus().emit('task:start', { taskId, command: description, filepath: '', status: record.status, type: 'SubAgent', agentType }, sessionId)

    const promise = executeFn(abortController).then((raw) => {
      const result = typeof raw === 'string' ? raw : raw.result
      const usage = typeof raw === 'string' ? undefined : raw.usage
      record.output = result
      if (usage) record.usage = usage
      try { fs.writeFileSync(filepath, result) } catch (e) {
        logWarn(`[TaskManager] writeFileSync failed for agent task: ${e}`)
      }
      this._finishTask(record, 0)
    }).catch((error) => {
      const isAborted = abortController.signal.aborted
      const msg = isAborted
        ? '[Agent interrupted]'
        : `[Agent error: ${error instanceof Error ? error.message : String(error)}]`
      if (!record.output) record.output = msg
      try { fs.appendFileSync(filepath, msg) } catch {}
      this._finishTask(record, isAborted ? 0 : 1)
    })

    record._promise = promise

    return { taskId, filepath }
  }

  /**
   * 接管前台空闲超时的 MCP 工具调用，转为后台托管。
   * 配额已满时返回 null（不中止已在执行的 MCP 调用，由调用方降级继续前台等待）。
   * MCP 结果不落临时文件（避免中途停止留孤儿文件），结束时保留在内存供 getTaskOutput 读取。
   */
  takeoverMCPTask(opts: {
    command: string
    toolUseId: string
    sessionId?: string
    abortController: AbortController
    progress?: string
  }): { taskId: string; filepath: string } | null {
    if (this._countRunning(opts.sessionId) >= TaskManager.MAX_RUNNING_TASKS) {
      logWarn(`[TaskManager] takeoverMCPTask skipped: session ${opts.sessionId} reached MAX_RUNNING_TASKS (${TaskManager.MAX_RUNNING_TASKS})`)
      return null
    }
    const taskId = crypto.randomBytes(4).toString('hex')
    const filepath = ''

    const record: TaskRecord = {
      taskId,
      sessionId: opts.sessionId,
      type: 'MCPTool',
      command: opts.command,
      toolUseId: opts.toolUseId,
      filepath,
      status: 'running',
      output: '',
      ...(opts.progress !== undefined ? { progress: opts.progress } : {}),
      _abortController: opts.abortController,
      startTime: Date.now(),
    }
    this.tasks.set(taskId, record)

    logInfo(`[TaskManager] takeoverMCPTask taskId=${taskId} command=${opts.command}`)
    getEventBus().emit('task:start', {
      taskId,
      command: opts.command,
      filepath,
      status: record.status,
      type: 'MCPTool',
      ...(opts.progress !== undefined ? { progress: opts.progress } : {}),
    }, record.sessionId)

    return { taskId, filepath }
  }

  /**
   * 覆盖更新后台 MCP 任务的最新进度文案，并经节流推送 task:progress 事件。
   * 进度与最终结果严格分离，不写入 .output 文件。
   */
  updateTaskProgress(taskId: string, progress: string, current?: number, total?: number): void {
    const record = this.tasks.get(taskId)
    if (!record || record.status !== 'running') return

    record.progress = progress
    const payload: TaskProgressData = {
      taskId,
      progress,
      ...(current !== undefined ? { current } : {}),
      ...(total !== undefined ? { total } : {}),
    }

    if (!record._progressTimer) {
      getEventBus().emit('task:progress', payload, record.sessionId)
      record._progressTimer = setTimeout(() => {
        record._progressTimer = undefined
        const pending = record._pendingProgress
        record._pendingProgress = undefined
        if (pending && record.status === 'running') {
          getEventBus().emit('task:progress', {
            taskId,
            progress: pending.progress,
            ...(pending.current !== undefined ? { current: pending.current } : {}),
            ...(pending.total !== undefined ? { total: pending.total } : {}),
          } satisfies TaskProgressData, record.sessionId)
        }
      }, TaskManager.PROGRESS_THROTTLE_MS)
      record._progressTimer.unref?.()
    } else {
      record._pendingProgress = { progress, current, total }
    }
  }

  /**
   * 完结后台 MCP 任务：写入干净的最终结果并触发 task:end 与会话通知。
   * extraBlocks 为归一化后的附加内容块（如图片），仅随本次通知直传模型，不留在内存中。
   */
  finalizeMCPTask(
    taskId: string,
    exitCode: number,
    outputText: string,
    extraBlocks?: Anthropic.ContentBlockParam[],
  ): void {
    const record = this.tasks.get(taskId)
    if (!record || record.status !== 'running') return
    this._clearProgressTimer(record)
    record.output = outputText
    this._finishTask(record, exitCode, extraBlocks)
  }

  private _clearProgressTimer(record: TaskRecord): void {
    if (record._progressTimer) {
      clearTimeout(record._progressTimer)
      record._progressTimer = undefined
    }
    record._pendingProgress = undefined
  }

  /**
   * 停止所有正在运行的任务（可按会话过滤）
   */
  stopAllTasks(sessionId?: string): number {
    const running = this.getRunningTasks()
    let count = 0
    for (const record of running) {
      if (sessionId && record.sessionId !== sessionId) continue
      if (this.stopTask(record.taskId)) {
        count++
      }
    }
    return count
  }

  /**
   * 停止指定任务
   */
  stopTask(taskId: string): boolean {
    const record = this.tasks.get(taskId)
    if (!record || record.status !== 'running') return false

    // 清理定时器
    if (record._pollTimer) {
      clearInterval(record._pollTimer)
      record._pollTimer = undefined
    }
    this._clearProgressTimer(record)

    // kill 进程 / abort agent
    let killed = false
    if (record._process) {
      killed = killProcess(record._process)
    }
    if (record._shellProcess) {
      killed = killProcess(record._shellProcess) || killed
    }
    if (record._abortController) {
      record._abortController.abort()
      killed = true
    }

    if (!killed) {
      logWarn(`[TaskManager] stopTask taskId=${taskId} kill failed`)
      return false
    }

    record.status = 'killed'
    record.endTime = Date.now()
    logInfo(`[TaskManager] stopTask taskId=${taskId} pid=${record.pid}`)

    // 前台 SubAgent 不发 task:end / 不 notify（结果由 Agent.ts yield 返回）；
    // 后台任务被手动停止（stopTask / disposeSession）只发 task:end，不再反向 _notify 唤醒主对话，与 RunShell / MCPTool 保持一致
    if (!record.foreground) {
      getEventBus().emit('task:end', {
        taskId,
        status: 'killed',
        summary: this._formatTaskSummary(record, 'killed'),
      }, record.sessionId)
    }

    // 输出已落盘到 filepath，清空内存缓存释放内存
    record.output = ''
    this._pruneFinishedTasks(record.sessionId)
    return true
  }

  /**
   * 等待任务完成（Promise）
   */
  waitForTask(taskId: string, timeout: number = 30000, onChunk?: (delta: string) => void, abortSignal?: AbortSignal): Promise<TaskRecord> {
    return new Promise((resolve) => {
      const record = this.tasks.get(taskId)
      if (!record) {
        resolve({ taskId, type: 'RunShell', command: '', toolUseId: '', filepath: '', status: 'failed', output: '', startTime: 0 })
        return
      }

      if (record.status !== 'running') {
        resolve(record)
        return
      }

      let unwatch: (() => void) | undefined

      if (onChunk) {
        unwatch = this.watchTask(taskId, onChunk)
      }

      const cleanup = () => {
        if (unwatch) unwatch()
        clearTimeout(timer)
        getEventBus().off('task:end', taskEventListener)
      }

      const timer = setTimeout(() => {
        cleanup()
        resolve(record)
      }, timeout)

      const taskEventListener = (data: any) => {
        if (data.taskId === taskId) {
          cleanup()
          resolve(record)
        }
      }

      getEventBus().on('task:end', taskEventListener)

      // 中断支持：停止等待，不影响后台任务本身
      if (abortSignal) {
        if (abortSignal.aborted) {
          cleanup()
          resolve(record)
          return
        }
        abortSignal.addEventListener('abort', () => {
          cleanup()
          resolve(record)
        }, { once: true })
      }
    })
  }

  /**
   * 清理指定会话的后台任务（会话级 dispose）
   */
  disposeSession(sessionId: string): void {
    for (const record of Array.from(this.tasks.values())) {
      if (record.sessionId !== sessionId) continue
      if (record.status === 'running') {
        this.stopTask(record.taskId)
      }
      this.tasks.delete(record.taskId)
      this.watchers.delete(record.taskId)
    }
  }

  /**
   * 清理所有资源
   */
  dispose(): void {
    for (const record of this.tasks.values()) {
      if (record.status !== 'running') continue
      try {
        if (record._pollTimer) {
          clearInterval(record._pollTimer)
          record._pollTimer = undefined
        }
        this._clearProgressTimer(record)
        let killed = false
        if (record._process) {
          killed = killProcess(record._process)
        }
        if (record._shellProcess) {
          killed = killProcess(record._shellProcess) || killed
        }
        if (record._abortController) {
          record._abortController.abort()
          killed = true
        }
        if (!killed) {
          logWarn(`[TaskManager] dispose: kill failed for taskId=${record.taskId} pid=${record.pid}`)
        }
        record.status = 'killed'
        // 前台 SubAgent 不发 task:end（与 task:start 保持对称）
        if (!record.foreground) {
          getEventBus().emit('task:end', {
            taskId: record.taskId,
            status: 'killed',
            summary: this._formatTaskSummary(record, 'killed'),
          }, record.sessionId)
        }
      } catch (error) {
        logError(`[TaskManager] dispose: error cleaning up taskId=${record.taskId}: ${error}`)
        record.status = 'killed'
      }
    }
    this.tasks.clear()
    this.watchers.clear()
  }

  private _notifyWatchers(taskId: string, delta: string) {
    const cbs = this.watchers.get(taskId)
    if (!cbs?.size) return
    cbs.forEach(cb => cb(delta))
  }

  private _formatTaskSummary(record: TaskRecord, status: string): string {
    // 摘要是一行纯文本（前端按原样渲染），而命令常是多行内联脚本 / heredoc：
    // 先折叠空白成单行再截断，否则换行会原样透出、截断点落在语句中间，一行摘要被撑成两行
    const oneLine = record.command.replace(/\s+/g, ' ').trim()
    const cmd = oneLine.length > 50
      ? oneLine.slice(0, 50) + '...'
      : oneLine
    return `${record.type} "${cmd}" ${status}`
  }

  private _finishTask(record: TaskRecord, exitCode: number, extraBlocks?: Anthropic.ContentBlockParam[]) {
    if (record.status !== 'running') return
    this._clearProgressTimer(record)

    record.status = exitCode === 0 ? 'completed' : 'failed'
    record.exitCode = exitCode
    record.endTime = Date.now()

    // 清理 watchers
    this.watchers.delete(record.taskId)

    // 前台 SubAgent 不发 task:end（与 task:start 保持对称，结果由 Agent.ts yield 返回）
    // 只有后台任务（包括转后台的）才发事件 + notify
    if (!record.foreground) {
      getEventBus().emit('task:end', {
        taskId: record.taskId,
        status: record.status,
        summary: this._formatTaskSummary(record, record.status),
      }, record.sessionId)
      this._notify(record, extraBlocks)
    }
    // 已落盘的任务清空内存缓存释放内存（后续读取走 getTaskOutput → 文件）；
    // 不落盘的任务（如 MCPTool）保留内存副本供 getTaskOutput 读取，按 MAX_OUTPUT_BYTES 限幅并随 _pruneFinishedTasks 淘汰
    if (record.filepath) {
      record.output = ''
    } else if (record.output.length > MAX_OUTPUT_BYTES) {
      record.output = record.output.slice(0, MAX_OUTPUT_BYTES)
    }
    this._pruneFinishedTasks(record.sessionId)
  }

  /**
   * 清理已结束的任务，按会话独立保留最新的 MAX_FINISHED_TASKS 个
   * 按 sessionId 分组裁剪，避免某个会话频繁产出任务挤掉其他会话的历史记录
   */
  private _pruneFinishedTasks(sessionId?: string) {
    const finished = Array.from(this.tasks.values())
      .filter(t => t.status !== 'running' && t.sessionId === sessionId)
    if (finished.length <= TaskManager.MAX_FINISHED_TASKS) return
    const toRemove = finished.slice(0, finished.length - TaskManager.MAX_FINISHED_TASKS)
    for (const t of toRemove) {
      this.tasks.delete(t.taskId)
      this.watchers.delete(t.taskId)
    }
  }

  private _notify(record: TaskRecord, extraBlocks?: Anthropic.ContentBlockParam[]) {
    const cb = record.sessionId ? this.notifyRegistry.get(record.sessionId) : undefined
    if (!cb) return
    let msg: string
    if (record.type === 'SubAgent') {
      const usageLine = record.usage
        ? `\n- tokens: ${record.usage.totalTokens}, tool_uses: ${record.usage.toolUses}, duration: ${record.usage.durationMs}ms`
        : ''
      msg = `[task-notification] task_id=${record.taskId} tool_use_id=${record.toolUseId} status=${record.status}
- summary: Agent "${record.command}" ${record.status}${usageLine}
- result:
${record.output}`
    } else if (record.type === 'MCPTool') {
      msg = `[task-notification] task_id=${record.taskId} tool_use_id=${record.toolUseId} status=${record.status}
- summary: MCP tool "${record.command}" ${record.status}
- result:
${record.output || '(no content)'}`
    } else {
      msg = `[task-notification] task_id=${record.taskId} tool_use_id=${record.toolUseId} status=${record.status}
- summary: Background shell command ${record.status} (exit code ${record.exitCode ?? 'N/A'})
- output_file: ${record.filepath}
To retrieve the result, read the output file: ${record.filepath}`
    }
    cb(msg, extraBlocks?.length ? { extraBlocks } : undefined)
  }
}

// 单例
let instance: TaskManager | null = null

export function getTaskManager(): TaskManager {
  if (!instance) {
    instance = new TaskManager()
  }
  return instance
}
