import { z } from 'zod'
import { Tool } from './base/Tool'
import { getTaskManager } from '../manager/TaskManager'
import { getEventBus } from '../events/EventSystem'
import type { ToolExecutionChunkData } from '../events/types'
import { MAIN_AGENT_ID } from '../manager/StateManager'
import { formatOutput } from '../util/shell'
import { TOOL_NAME_PEEK_BG_JOB, TOOL_NAME_RUN_SHELL } from '../prompt/tool'
import { TOOL_INTERRUPT_MSG } from '../util/message'

export const toolParams = z.strictObject({
  job_id: z.string().describe('ID of the background task whose output you want'),
  wait: z
    .boolean()
    .optional()
    .default(true)
    .describe('When true (default), waits until the task finishes before returning. Set to false to get a snapshot of the current output immediately.'),
  wait_timeout: z
    .number()
    .optional()
    .default(30000)
    .describe('How long to wait (in ms) for task completion when wait is true. Defaults to 30000 (30 seconds).'),
})

type In = typeof toolParams
type ToolOut = {
  taskId: string
  retrievalStatus: string
  taskStatus: string
  taskType: string
  output: string
  interrupted?: boolean  // 等待途中被用户中断，output 只是中断前累积的部分输出
}

export const PeekBgJob = {
  name: TOOL_NAME_PEEK_BG_JOB,
  description() {
    return `Retrieve the output or latest progress of a background task (shell command started by ${TOOL_NAME_RUN_SHELL}, subagent, or long-running MCP tool). Use wait=true (default) to wait for completion, or wait=false to get the current snapshot immediately.`
  },
  isSafe() {
    return true
  },
  supportsInterrupt() {
    return true
  },
  toolParams,
  genToolResultMessage(data: ToolOut) {
    return {
      title: data.taskId,
      summary: '',
      content: data.output || '(no content)',
    }
  },
  getDisplayTitle(input: any) {
    return `${input?.job_id}`
  },
  genResultForAssistant(data: ToolOut): string {
    // 中断时末尾补一行说明，避免模型把中断前累积的部分输出当成全部
    const note = data.interrupted ? `\n${TOOL_INTERRUPT_MSG} The output above is partial (captured before the interruption); the task may still be running.` : ''
    return `[${TOOL_NAME_PEEK_BG_JOB}] task_id=${data.taskId} task_type=${data.taskType} status=${data.taskStatus} retrieval=${data.retrievalStatus}
- output:
${data.output}${note}`
  },
  async *call({ job_id, wait = true, wait_timeout = 30000 }: { job_id: string; wait?: boolean; wait_timeout?: number }, agentContext: any) {
    const manager = getTaskManager()
    const record = manager.getTask(job_id)

    if (!record) {
      const data: ToolOut = { taskId: job_id, retrievalStatus: 'not_found', taskStatus: 'not_found', taskType: '', output: '' }
      yield { type: 'result', data, resultForAssistant: this.genResultForAssistant(data) }
      return
    }

    // wait=false 或任务已完成，直接返回当前快照
    // MCPTool 运行中展示最新进度文案（不与最终结果混在一起）；已结束任务的 output 已被清空，getTaskOutput 会回退读取输出文件
    if (!wait || record.status !== 'running') {
      const output = record.type === 'MCPTool' && record.status === 'running'
        ? (record.progress || '(running, no progress yet)')
        : truncateOutput(manager.getTaskOutput(job_id))
      const data: ToolOut = { taskId: job_id, retrievalStatus: record.status, taskStatus: record.status, taskType: record.type, output }
      yield { type: 'result', data, resultForAssistant: this.genResultForAssistant(data) }
      return
    }

    // wait=true，等待任务完成
    // 只有 RunShell 是流式增量输出，SubAgent 与 MCPTool 不走 watchTask delta 累加
    const isMainAgent = agentContext?.agentId === MAIN_AGENT_ID
    const onChunk = (isMainAgent && record.type === 'RunShell') ? (delta: string) => {
      const chunkData: ToolExecutionChunkData = {
        agentId: agentContext.agentId,
        toolId: agentContext.currentToolUseID || '',
        toolName: TOOL_NAME_PEEK_BG_JOB,
        title: `${job_id}`,
        summary: '',
        content: delta,
      }
      getEventBus().emit('tool:execution:chunk', chunkData, agentContext.sessionId)
    } : undefined

    const abortSignal = agentContext?.abortController?.signal
    const finalRecord = await manager.waitForTask(job_id, wait_timeout, onChunk, abortSignal)
    const interrupted = abortSignal?.aborted ?? false
    const output = finalRecord.type === 'MCPTool' && finalRecord.status === 'running'
      ? (finalRecord.progress || '(running, no progress yet)')
      : truncateOutput(manager.getTaskOutput(job_id))
    const retrievalStatus = interrupted ? 'not_ready' : (finalRecord.status === 'running' ? 'timeout' : 'completed')
    const data: ToolOut = { taskId: job_id, retrievalStatus, taskStatus: finalRecord.status, taskType: finalRecord.type, output, ...(interrupted ? { interrupted: true } : {}) }
    yield { type: 'result', data, resultForAssistant: this.genResultForAssistant(data) }
  },
} satisfies Tool<In, ToolOut>

function truncateOutput(output: string): string {
  const { truncatedContent } = formatOutput(output)
  return truncatedContent
}
