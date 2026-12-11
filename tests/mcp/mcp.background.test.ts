import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type Anthropic from '@anthropic-ai/sdk'
import { isolate, wait } from '../helpers/isolate'
import type { MCPClient, MCPProgress } from '../../src/services/mcp/MCPClient'
import type { MCPToolDefinition, MCPToolResult } from '../../src/types/mcp'

isolate('mcp-background')

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createMCPToolAdapter } = require('../../src/services/mcp/MCPToolAdapter') as typeof import('../../src/services/mcp/MCPToolAdapter')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { MCPClient: RealMCPClient } = require('../../src/services/mcp/MCPClient') as typeof import('../../src/services/mcp/MCPClient')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getTaskManager } = require('../../src/manager/TaskManager') as typeof import('../../src/manager/TaskManager')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getConfManager } = require('../../src/manager/ConfManager') as typeof import('../../src/manager/ConfManager')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { EventBus } = require('../../src/events/EventSystem') as typeof import('../../src/events/EventSystem')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { MAIN_AGENT_ID } = require('../../src/manager/StateManager') as typeof import('../../src/manager/StateManager')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PeekBgJob } = require('../../src/tools/PeekBgJob') as typeof import('../../src/tools/PeekBgJob')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { StopBgJob } = require('../../src/tools/StopBgJob') as typeof import('../../src/tools/StopBgJob')

getConfManager().setCoreConfig({})

// 合法 1x1 PNG base64（供图片结果测试）
const ONE_PX_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

interface DeferredCall {
  toolName: string
  args: Record<string, unknown>
  signal?: AbortSignal
  onprogress?: (p: MCPProgress) => void
  timeout?: number
  resolve: (res: MCPToolResult) => void
  reject: (err: Error) => void
}

function createFakeClient() {
  const calls: DeferredCall[] = []
  const client = {
    callTool(
      toolName: string,
      args: Record<string, unknown>,
      opts?: { signal?: AbortSignal; onprogress?: (p: MCPProgress) => void; timeout?: number },
    ): Promise<MCPToolResult> {
      return new Promise<MCPToolResult>((resolve, reject) => {
        const entry: DeferredCall = {
          toolName,
          args,
          signal: opts?.signal,
          onprogress: opts?.onprogress,
          timeout: opts?.timeout,
          resolve,
          reject,
        }
        calls.push(entry)
        opts?.signal?.addEventListener('abort', () => {
          reject(new Error('Aborted'))
        }, { once: true })
      })
    },
  } as unknown as MCPClient
  return { client, calls }
}

const TOOL_DEF: MCPToolDefinition = {
  name: 'long_job',
  description: 'A long-running MCP tool',
  toolParams: {
    type: 'object',
    properties: { seconds: { type: 'number' } },
  },
}

async function runTool(tool: ReturnType<typeof createMCPToolAdapter>, input: any, ctx: any) {
  let out: any
  for await (const item of tool.call(input, ctx)) {
    out = item
  }
  return out
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!()
  }
  getConfManager().updateCoreConfig({ disableBackgroundTasks: false })
})

test('同步快完成：未到转后台阈值直接返回，不转后台、不发 task:start', async () => {
  const sessionId = 'sess-sync-fast'
  const { client, calls } = createFakeClient()
  const taskStarts: any[] = []
  const bus = EventBus.getInstance()
  const onStart = (d: any) => taskStarts.push(d)
  bus.on('task:start', onStart, sessionId)
  cleanups.push(() => {
    bus.off('task:start', onStart)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 50,
    foregroundTransferMs: 120,
    bgCallTimeoutMs: 5000,
  })
  const ac = new AbortController()
  const p = runTool(tool, { seconds: 1 }, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: ac,
    currentToolUseID: 'toolu_sync_1',
  })

  await wait(15)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].timeout, 5000)
  calls[0].resolve({ content: [{ type: 'text', text: 'fast ok' }] })

  const out = await p
  assert.equal(out.resultForAssistant, 'fast ok')
  assert.equal(taskStarts.length, 0)
  assert.equal(getTaskManager().getTaskList(sessionId).length, 0)
})

test('无进度长任务超时自动转后台：主对话中断不误杀，完成后带图片 extraBlocks 通知', async () => {
  const sessionId = 'sess-bg-image'
  const { client, calls } = createFakeClient()
  const taskStarts: any[] = []
  const taskEnds: any[] = []
  const notifications: Array<{ msg: string; extraBlocks?: Anthropic.ContentBlockParam[] }> = []

  const bus = EventBus.getInstance()
  const onStart = (d: any) => taskStarts.push(d)
  const onEnd = (d: any) => taskEnds.push(d)
  bus.on('task:start', onStart, sessionId)
  bus.on('task:end', onEnd, sessionId)
  getTaskManager().setNotifyCallback(sessionId, (msg, opts) => {
    notifications.push({ msg, extraBlocks: opts?.extraBlocks })
  })
  cleanups.push(() => {
    bus.off('task:start', onStart)
    bus.off('task:end', onEnd)
    getTaskManager().removeNotifyCallback(sessionId)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'design', TOOL_DEF, {
    slowCallNoticeMs: 15,
    foregroundTransferMs: 60,
    bgCallTimeoutMs: 5000,
  })
  const mainAc = new AbortController()
  const out = await runTool(tool, { seconds: 90 }, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: mainAc,
    currentToolUseID: 'toolu_bg_img',
  })

  assert.equal(out.isError, false)
  assert.match(String(out.resultForAssistant), /moved to background/)
  assert.equal(taskStarts.length, 1)
  assert.equal(taskStarts[0].type, 'MCPTool')
  const taskId: string = taskStarts[0].taskId

  // 转后台后主对话按 Esc（abort）：不能误杀后台 MCP
  mainAc.abort()
  await wait(15)
  assert.equal(calls[0].signal?.aborted, false, '主对话中断不应中止已转后台的 MCP 任务')
  assert.equal(getTaskManager().getTask(taskId)?.status, 'running')

  // 后台 MCP 返回文字 + 图片
  calls[0].resolve({
    content: [
      { type: 'text', text: '渲染完成 1920x1080' },
      { type: 'image', mimeType: 'image/png', data: ONE_PX_PNG_BASE64 },
    ],
  })
  await wait(30)

  assert.equal(taskEnds.length, 1)
  assert.equal(taskEnds[0].taskId, taskId)
  assert.equal(taskEnds[0].status, 'completed')

  // 1) MCP 不建临时文件（filepath 为空，不留孤儿文件），getTaskOutput 从内存返回纯文本（不含 base64）
  assert.equal(taskStarts[0].filepath, '')
  const outputText = getTaskManager().getTaskOutput(taskId)
  assert.match(outputText, /渲染完成 1920x1080/)
  assert.match(outputText, /\[Image: image\/png\]/)
  assert.equal(outputText.includes(ONE_PX_PNG_BASE64), false)

  // 2) [task-notification] 直接放完整工具结果 + extraBlocks 图片（无 output_file、不截断、不走用户 attachments）
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].msg, /\[task-notification\]/)
  assert.match(notifications[0].msg, /渲染完成 1920x1080/)
  assert.equal(notifications[0].msg.includes('output_file:'), false, 'MCP 通知不应带 output_file')
  assert.equal(notifications[0].extraBlocks?.length, 1)
  assert.equal(notifications[0].extraBlocks?.[0].type, 'image')

  // 3) 对已完成任务再次 stopTask：返回 false，不覆盖终态、不重复发 task:end
  assert.equal(getTaskManager().stopTask(taskId), false)
  assert.equal(getTaskManager().getTask(taskId)?.status, 'completed')
  assert.equal(taskEnds.length, 1)
})

test('后台 MCP 超长文本结果完整直出，不截断、不带 output_file', async () => {
  const sessionId = 'sess-bg-long-text'
  const { client, calls } = createFakeClient()
  const notifications: string[] = []
  getTaskManager().setNotifyCallback(sessionId, (msg) => notifications.push(msg))
  cleanups.push(() => {
    getTaskManager().removeNotifyCallback(sessionId)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 15,
    foregroundTransferMs: 40,
    bgCallTimeoutMs: 5000,
  })
  const transferOut = await runTool(tool, {}, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: new AbortController(),
    currentToolUseID: 'toolu_long_text',
  })
  assert.equal(String(transferOut.resultForAssistant).includes('Output:'), false)

  const longText = 'A'.repeat(6000) + '-TAIL'
  calls[0].resolve({ content: [{ type: 'text', text: longText }] })
  await wait(30)

  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].includes('output_file:'), false)
  assert.equal(notifications[0].includes(longText), true, '完整长文本应原样直出不截断')
})

test('带进度长任务：持续报进度不重置计时，总耗时满阈值照常转后台，之后覆盖式推 task:progress 且不污染最终结果', async () => {
  const sessionId = 'sess-bg-progress'
  const { client, calls } = createFakeClient()
  const chunks: any[] = []
  const taskStarts: any[] = []
  const progressEvents: any[] = []

  const bus = EventBus.getInstance()
  const onChunk = (d: any) => chunks.push(d)
  const onStart = (d: any) => taskStarts.push(d)
  const onProgress = (d: any) => progressEvents.push(d)
  bus.on('tool:execution:chunk', onChunk, sessionId)
  bus.on('task:start', onStart, sessionId)
  bus.on('task:progress', onProgress, sessionId)
  cleanups.push(() => {
    bus.off('tool:execution:chunk', onChunk)
    bus.off('task:start', onStart)
    bus.off('task:progress', onProgress)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 25,
    foregroundTransferMs: 100,
    bgCallTimeoutMs: 5000,
  })
  const mainAc = new AbortController()
  const runPromise = runTool(tool, { seconds: 150 }, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: mainAc,
    currentToolUseID: 'toolu_prog',
  })

  // 每 25ms 持续上报进度（远小于 100ms 阈值）：不重置转后台计时，总耗时满 100ms 仍应自动转后台
  let step = 0
  let lastForegroundStep = 0
  const progressTicker = setInterval(() => {
    if (taskStarts.length > 0 || !calls[0]) return
    step++
    lastForegroundStep = step
    calls[0].onprogress?.({ progress: step, total: 10, message: `step ${step}/10` })
  }, 25)
  cleanups.push(() => clearInterval(progressTicker))

  const out = await Promise.race([
    runPromise,
    wait(400).then(() => {
      throw new Error('持续报进度不应阻止总耗时满阈值自动转后台')
    }),
  ])
  clearInterval(progressTicker)

  assert.ok(lastForegroundStep >= 2, `转后台前应收到多次前台进度，实际 ${lastForegroundStep}`)
  const expectedLast = `step ${lastForegroundStep}/10`
  assert.match(String(out.resultForAssistant), new RegExp(`Latest progress: step ${lastForegroundStep}\\/10`))
  assert.equal(taskStarts.length, 1)
  assert.equal(taskStarts[0].progress, expectedLast)
  const taskId: string = taskStarts[0].taskId
  const chunkCountAtTransfer = chunks.length

  // 转后台后发新进度：不再发 tool:execution:chunk，而是覆盖更新 record.progress 并发 task:progress
  calls[0].onprogress?.({ progress: 8, total: 10, message: 'step 8/10' })
  assert.equal(chunks.length, chunkCountAtTransfer, '转后台后不再发前台 chunk')
  assert.equal(progressEvents.length, 1)
  assert.deepEqual(progressEvents[0], { taskId, progress: 'step 8/10', current: 8, total: 10 })

  // 节流窗口内连续上报两条，应最终发出最新一条覆盖值
  calls[0].onprogress?.({ progress: 9, total: 10, message: 'step 9/10' })
  calls[0].onprogress?.({ progress: 10, total: 10, message: 'step 10/10' })
  assert.equal(getTaskManager().getTaskList(sessionId)[0].progress, 'step 10/10')
  await wait(240)
  assert.equal(progressEvents[progressEvents.length - 1].progress, 'step 10/10')

  // PeekBgJob 在 running 时返回最新一条进度（非累加）
  let peekRunning: any
  for await (const r of PeekBgJob.call({ job_id: taskId, wait: false, wait_timeout: 1000 }, { sessionId, agentId: MAIN_AGENT_ID })) {
    peekRunning = r
  }
  assert.equal(peekRunning.data.output, 'step 10/10')

  // 最终完成：.output 和 getTaskOutput 只有干净的最终结果，绝不混入进度文本
  calls[0].resolve({ content: [{ type: 'text', text: 'FINAL RESULT ONLY' }] })
  await wait(30)

  const finalOutput = getTaskManager().getTaskOutput(taskId)
  assert.equal(finalOutput, 'FINAL RESULT ONLY')
  assert.equal(finalOutput.includes('step 10/10'), false)

  let peekEnded: any
  for await (const r of PeekBgJob.call({ job_id: taskId, wait: false, wait_timeout: 1000 }, { sessionId, agentId: MAIN_AGENT_ID })) {
    peekEnded = r
  }
  assert.equal(peekEnded.data.taskStatus, 'completed')
  assert.equal(peekEnded.data.output, 'FINAL RESULT ONLY')
})

test('StopBgJob 停止后台 MCP 任务：触发取消信号、标 killed、不重复发 task:end', async () => {
  const sessionId = 'sess-bg-stop'
  const { client, calls } = createFakeClient()
  const taskStarts: any[] = []
  const taskEnds: any[] = []
  const notifications: string[] = []

  const bus = EventBus.getInstance()
  const onStart = (d: any) => taskStarts.push(d)
  const onEnd = (d: any) => taskEnds.push(d)
  bus.on('task:start', onStart, sessionId)
  bus.on('task:end', onEnd, sessionId)
  getTaskManager().setNotifyCallback(sessionId, (msg) => notifications.push(msg))
  cleanups.push(() => {
    bus.off('task:start', onStart)
    bus.off('task:end', onEnd)
    getTaskManager().removeNotifyCallback(sessionId)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 20,
    foregroundTransferMs: 50,
    bgCallTimeoutMs: 5000,
  })
  await runTool(tool, { seconds: 100 }, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: new AbortController(),
    currentToolUseID: 'toolu_stop',
  })

  const taskId: string = taskStarts[0].taskId
  let stopOut: any
  for await (const r of StopBgJob.call({ job_id: taskId }, { sessionId, agentId: MAIN_AGENT_ID })) {
    stopOut = r
  }
  await wait(25)

  assert.equal(stopOut.data.stopped, true)
  assert.equal(calls[0].signal?.aborted, true, 'stopTask 应触发独立 AbortController 发送取消信号')
  assert.equal(getTaskManager().getTask(taskId)?.status, 'killed')
  assert.equal(taskEnds.length, 1, '不应在 reject 回调里重复发送 task:end')
  assert.equal(taskEnds[0].status, 'killed')
  assert.equal(notifications.length, 0, '手动 stopTask 不应再多发一次通知唤醒模型')
})

test('后台 MCP 异常断连或 isError 返回：流转 failed 并通知会话', async () => {
  const sessionId = 'sess-bg-fail'
  const { client, calls } = createFakeClient()
  const taskStarts: any[] = []
  const taskEnds: any[] = []
  const notifications: string[] = []

  const bus = EventBus.getInstance()
  const onStart = (d: any) => taskStarts.push(d)
  const onEnd = (d: any) => taskEnds.push(d)
  bus.on('task:start', onStart, sessionId)
  bus.on('task:end', onEnd, sessionId)
  getTaskManager().setNotifyCallback(sessionId, (msg) => notifications.push(msg))
  cleanups.push(() => {
    bus.off('task:start', onStart)
    bus.off('task:end', onEnd)
    getTaskManager().removeNotifyCallback(sessionId)
    getTaskManager().disposeSession(sessionId)
  })

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 20,
    foregroundTransferMs: 50,
    bgCallTimeoutMs: 5000,
  })
  await runTool(tool, { seconds: 100 }, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: new AbortController(),
    currentToolUseID: 'toolu_fail_1',
  })

  calls[0].reject(new Error('Server disconnected'))
  await wait(25)

  assert.equal(taskEnds.length, 1)
  assert.equal(taskEnds[0].status, 'failed')
  assert.match(getTaskManager().getTaskOutput(taskStarts[0].taskId), /Server disconnected/)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0], /status=failed/)
})

test('边界：子代理与 disableBackgroundTasks 不转后台，且子代理仍传 onprogress 保活', async () => {
  const sessionId = 'sess-bg-guards'
  const { client, calls } = createFakeClient()
  cleanups.push(() => getTaskManager().disposeSession(sessionId))

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 15,
    foregroundTransferMs: 40,
    bgCallTimeoutMs: 5000,
  })

  // 1) 子代理调用
  const subP = runTool(tool, {}, {
    sessionId,
    agentId: 'subagent-1',
    abortController: new AbortController(),
    currentToolUseID: 'toolu_sub',
  })
  await wait(70)
  assert.equal(getTaskManager().getTaskList(sessionId).length, 0, '子代理不应转后台')
  assert.equal(calls[0].timeout, RealMCPClient.CALL_IDLE_TIMEOUT)
  assert.equal(typeof calls[0].onprogress, 'function', '子代理也应传 onprogress 以保活进度计时')
  calls[0].resolve({ content: [{ type: 'text', text: 'sub ok' }] })
  assert.equal((await subP).resultForAssistant, 'sub ok')

  // 2) disableBackgroundTasks = true
  getConfManager().updateCoreConfig({ disableBackgroundTasks: true })
  const disabledP = runTool(tool, {}, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: new AbortController(),
    currentToolUseID: 'toolu_disabled',
  })
  await wait(70)
  assert.equal(getTaskManager().getTaskList(sessionId).length, 0, 'disableBackgroundTasks 时不应转后台')
  assert.equal(calls[1].timeout, RealMCPClient.CALL_IDLE_TIMEOUT)
  calls[1].resolve({ content: [{ type: 'text', text: 'disabled ok' }] })
  assert.equal((await disabledP).resultForAssistant, 'disabled ok')
})

test('边界：会话后台任务配额满（5个）时降级继续前台等待，不中止 MCP 调用', async () => {
  const sessionId = 'sess-bg-quota'
  const { client, calls } = createFakeClient()
  cleanups.push(() => getTaskManager().disposeSession(sessionId))

  // 先占满 5 个运行中后台任务
  for (let i = 0; i < 5; i++) {
    const taken = getTaskManager().takeoverMCPTask({
      command: `demo/job_${i}`,
      toolUseId: `toolu_fill_${i}`,
      sessionId,
      abortController: new AbortController(),
    })
    assert.ok(taken)
  }

  const tool = createMCPToolAdapter(client, 'demo', TOOL_DEF, {
    slowCallNoticeMs: 15,
    foregroundTransferMs: 40,
    bgCallTimeoutMs: 5000,
  })
  const p = runTool(tool, {}, {
    sessionId,
    agentId: MAIN_AGENT_ID,
    abortController: new AbortController(),
    currentToolUseID: 'toolu_6th',
  })

  await wait(70)
  assert.equal(calls[0].signal?.aborted, false, '配额满不应中止已有 MCP 调用')
  assert.equal(calls[0].timeout, RealMCPClient.CALL_IDLE_TIMEOUT, '配额已满时应沿用短空闲超时而非 30 分钟长超时')
  assert.equal(getTaskManager().getTaskList(sessionId).length, 5)
  calls[0].resolve({ content: [{ type: 'text', text: 'completed in foreground' }] })
  const out = await p
  assert.equal(out.resultForAssistant, 'completed in foreground')
})
