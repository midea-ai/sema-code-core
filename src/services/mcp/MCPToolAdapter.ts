/**
 * MCP 工具适配器 - 将 MCP 工具转换为 SemaCore Tool 接口
 */

import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { Tool } from '../../tools/base/Tool'
import { MCPClient, MCPProgress } from './MCPClient'
import { MCPToolDefinition, MCPToolResult } from '../../types/mcp'
import { normalizeImage, ImageTooLargeError } from '../../util/imageCompress'
import { logWarn } from '../../util/log'
import { TOOL_INTERRUPT_MSG } from '../../util/message'
import { MAIN_AGENT_ID } from '../../manager/StateManager'
import { getConfManager } from '../../manager/ConfManager'
import { getTaskManager } from '../../manager/TaskManager'
import { getEventBus } from '../../events/EventSystem'
import type { ToolExecutionChunkData } from '../../events/types'
import { getTimeTag } from '../../util/time'

// MCP 调用超过该时长仍未返回、且 server 没报过进度，才自建一条「运行中」chunk；短调用与自报进度的调用不发
const SLOW_CALL_NOTICE_MS = 6000
// 主代理且允许后台任务时：前台总耗时满该时长仍未完成即自动转后台托管（收到进度不重置，避免带进度长任务无限阻塞主对话）
const FOREGROUND_TRANSFER_MS = 60_000
// 等待期间后台任务配额占满时的接管重试间隔
const QUOTA_RETRY_MS = 5_000

export interface MCPToolAdapterOptions {
  /** 仅用于测试覆盖默认值 */
  slowCallNoticeMs?: number
  foregroundTransferMs?: number
  bgCallTimeoutMs?: number
}

/** 工具入参的单行展示（chunk / complete / permission 共用，保证同一调用的标题一致） */
function formatInputTitle(input?: Record<string, unknown>): string {
  if (!input) return ''
  return Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? `"${v}"` : String(v)}`)
    .join(', ')
}

/**
 * 将 MCP 工具转换为 SemaCore Tool 接口
 */
export function createMCPToolAdapter(
  client: MCPClient,
  serverName: string,
  toolDef: MCPToolDefinition,
  adapterOpts?: MCPToolAdapterOptions,
): Tool {
  // 将 JSON Schema 转换为 Zod Schema
  const toolParams = jsonSchemaToZod(toolDef.toolParams)
  const slowCallNoticeMs = adapterOpts?.slowCallNoticeMs ?? SLOW_CALL_NOTICE_MS
  const foregroundTransferMs = adapterOpts?.foregroundTransferMs ?? FOREGROUND_TRANSFER_MS
  const bgCallTimeoutMs = adapterOpts?.bgCallTimeoutMs ?? MCPClient.BG_CALL_IDLE_TIMEOUT

  const tool: Tool = {
    name: `mcp__${serverName.replace(/:/g, '_')}__${toolDef.name}`,
    description: toolDef.description || `MCP Tool: ${toolDef.name} from ${serverName}`,
    toolParams,

    isSafe: () => false,

    // 仅 server 显式标 destructiveHint=true 且未标只读才算破坏性；未标注按协议默认应视为 true，
    // 但这里刻意按「用户自装即信任」处理为非破坏性，否则 auto 模式下等同于全部转人工
    isDestructive: () => toolDef.annotations?.destructiveHint === true && toolDef.annotations?.readOnlyHint !== true,

    // 中断在 call 内部消化为 interrupted 结果（与 generate_image 一致），宿主收到的是带 interrupted 的 complete 而非 error
    supportsInterrupt: () => true,

    async *call(input: z.infer<typeof toolParams>, agentContext: any) {
      const mainSignal: AbortSignal | undefined = agentContext?.abortController?.signal
      const isMainAgent = agentContext?.agentId === MAIN_AGENT_ID
      const disableBackground = getConfManager().getCoreConfig()?.disableBackgroundTasks ?? false
      const canTransfer = isMainAgent && !disableBackground && getTaskManager().hasCapacity(agentContext?.sessionId)

      // 独立 AbortController：前台与主对话联动（Esc 同步中断），转后台瞬间解耦（主对话中断不误杀后台 MCP）
      const mcpAbortController = new AbortController()
      const onMainAbort = () => mcpAbortController.abort()
      if (mainSignal) {
        if (mainSignal.aborted) {
          mcpAbortController.abort()
        } else {
          mainSignal.addEventListener('abort', onMainAbort, { once: true })
        }
      }
      const unlinkMainAbort = () => {
        mainSignal?.removeEventListener('abort', onMainAbort)
      }

      // 运行中提示只发给主代理（子代理的工具行宿主不展示）。两条来源：
      // - server 的 notifications/progress：前台转 chunk（不重置 60s 转后台计时，仅在 SDK 层保活防僵尸）；转后台后改走 TaskManager 覆盖式进度
      // - 自建提示：超过 SLOW_CALL_NOTICE_MS 仍无返回也无进度才发一条；server 已先报过进度或已转后台就不发
      // 子代理传空回调保活（让 SDK 带 progressToken，带进度工具不被 2 分钟空闲超时误杀）
      const emitChunk = isMainAgent
        ? (text: string) => {
            const chunkData: ToolExecutionChunkData = {
              agentId: agentContext.agentId,
              toolId: agentContext.currentToolUseID || '',
              toolName: tool.name,
              title: formatInputTitle(input),
              summary: '',
              content: `${getTimeTag()}${text}\n`,
            }
            getEventBus().emit('tool:execution:chunk', chunkData, agentContext.sessionId)
          }
        : undefined

      let mode: 'foreground' | 'background' | 'finished' = 'foreground'
      let progressSeen = false
      let lastProgress: string | undefined
      let bgTaskId: string | undefined

      let transferResolve: (() => void) | undefined
      const transferSignal = new Promise<void>(resolve => {
        transferResolve = resolve
      })

      let transferTimer: ReturnType<typeof setTimeout> | undefined
      const clearTransferTimer = () => {
        if (transferTimer) {
          clearTimeout(transferTimer)
          transferTimer = undefined
        }
      }

      const noticeTimer = emitChunk
        ? setTimeout(() => {
            if (mode === 'foreground' && !progressSeen) {
              emitChunk(`Calling ${serverName}/${toolDef.name}...`)
            }
          }, slowCallNoticeMs)
        : undefined

      const scheduleTransfer = (delayMs: number) => {
        clearTransferTimer()
        if (!canTransfer || mode !== 'foreground') return
        transferTimer = setTimeout(() => {
          transferTimer = undefined
          if (mode !== 'foreground' || mcpAbortController.signal.aborted) return
          const inputTitle = formatInputTitle(input)
          const commandLabel = inputTitle ? `${serverName}/${toolDef.name} (${inputTitle})` : `${serverName}/${toolDef.name}`
          const taken = getTaskManager().takeoverMCPTask({
            command: commandLabel,
            toolUseId: agentContext?.currentToolUseID || '',
            sessionId: agentContext?.sessionId,
            abortController: mcpAbortController,
            progress: lastProgress,
          })
          if (!taken) {
            // 等待期间并发占满配额：不中止已执行的 MCP 调用，短暂间隔后重试接管（有空位即转后台）
            scheduleTransfer(Math.min(foregroundTransferMs, QUOTA_RETRY_MS))
            return
          }
          mode = 'background'
          bgTaskId = taken.taskId
          unlinkMainAbort()
          if (noticeTimer) clearTimeout(noticeTimer)
          transferResolve?.()
        }, delayMs)
      }

      const onprogress = isMainAgent
        ? (p: MCPProgress) => {
            if (mode === 'finished') return
            const text = p.message || (p.total !== undefined ? `${p.progress}/${p.total}` : String(p.progress))
            progressSeen = true
            lastProgress = text
            if (mode === 'foreground') {
              emitChunk!(text)
            } else if (mode === 'background' && bgTaskId) {
              getTaskManager().updateTaskProgress(bgTaskId, text, p.progress, p.total)
            }
          }
        : () => {}

      scheduleTransfer(foregroundTransferMs)

      type CallOutcome =
        | { kind: 'ok'; raw: MCPToolResult }
        | { kind: 'err'; error: unknown }

      const settledPromise: Promise<CallOutcome> = client.callTool(toolDef.name, input, {
        signal: mcpAbortController.signal,
        onprogress,
        timeout: canTransfer ? bgCallTimeoutMs : MCPClient.CALL_IDLE_TIMEOUT,
      }).then(
        raw => ({ kind: 'ok' as const, raw }),
        error => ({ kind: 'err' as const, error }),
      )

      const raceResult = canTransfer
        ? await Promise.race([
            settledPromise,
            transferSignal.then(() => ({ kind: 'transferred' as const })),
          ])
        : await settledPromise

      // 前台超时转后台：前台立刻收口并释放主对话，后台继续等待 callTool 完成后发通知唤醒
      if (raceResult.kind === 'transferred') {
        const taskId = bgTaskId!
        void settledPromise.then(async (outcome) => {
          mode = 'finished'
          if (outcome.kind === 'ok') {
            const normalized = await normalizeMCPImages(outcome.raw)
            const text = formatMCPResultText(normalized)
            const imageBlocks = extractMCPImageBlocks(normalized)
            const exitCode = normalized.isError === true ? 1 : 0
            getTaskManager().finalizeMCPTask(taskId, exitCode, text, imageBlocks)
          } else {
            const errMsg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
            getTaskManager().finalizeMCPTask(taskId, 1, `MCP tool failed: ${errMsg}`)
          }
        })

        const progressNote = lastProgress ? `\nLatest progress: ${lastProgress}` : ''
        const transferMsg = `MCP tool "${serverName}/${toolDef.name}" moved to background after ${Math.round(foregroundTransferMs / 1000)}s without completion.${progressNote}\nTask ID: ${taskId}\nIt will continue running independently. You will be notified when it completes.`
        const transferredResult: MCPToolResult = {
          content: [{ type: 'text', text: transferMsg }],
        }
        yield {
          type: 'result' as const,
          data: transferredResult,
          resultForAssistant: transferMsg,
          isError: false,
        }
        return
      }

      // 前台收尾（正常完成 / 业务 isError / 用户中断 / 异常）
      mode = 'finished'
      clearTransferTimer()
      if (noticeTimer) clearTimeout(noticeTimer)
      unlinkMainAbort()

      let result: MCPToolResult
      if (raceResult.kind === 'err') {
        // 用户中断：信号已传给 SDK，本地立即以 abort 拒绝，按正常结果返回；非中断的失败照常抛出
        if (!mcpAbortController.signal.aborted) throw raceResult.error
        result = { content: [], interrupted: true }
      } else {
        result = await normalizeMCPImages(raceResult.raw)
      }

      yield {
        type: 'result' as const,
        data: result,
        resultForAssistant: result.interrupted ? TOOL_INTERRUPT_MSG : buildMCPResultForAssistant(result),
        isError: result.isError === true,
      }
    },

    genResultForAssistant(output: MCPToolResult): Anthropic.ToolResultBlockParam['content'] {
      return output.interrupted ? TOOL_INTERRUPT_MSG : buildMCPResultForAssistant(output)
    },

    getDisplayTitle(_input?: z.infer<typeof toolParams>): string {
      return `MCP: ${serverName}/${toolDef.name}`
    },

    genToolResultMessage(output: MCPToolResult, input?: z.infer<typeof toolParams>) {
      return {
        title: formatInputTitle(input),
        summary: '',
        content: output.interrupted ? 'Tool use interrupted by user' : formatMCPResultText(output)
      }
    },

    genToolPermission(input?: z.infer<typeof toolParams>) {
      return {
        title: formatInputTitle(input) || `MCP: ${toolDef.name}`,
        content: toolDef.description || `MCP Tool: ${toolDef.name} from ${serverName}`
      }
    }
  }

  return tool
}

/**
 * JSON Schema 转 Zod Schema
 */
function jsonSchemaToZod(schema: MCPToolDefinition['toolParams']): z.ZodObject<any> {
  const shape: Record<string, z.ZodTypeAny> = {}

  if (schema.properties) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      let zodType: z.ZodTypeAny = createZodType(prop)

      // 添加描述
      if (prop.description) {
        zodType = zodType.describe(prop.description)
      }

      // 处理可选字段
      if (!schema.required?.includes(key)) {
        zodType = zodType.optional()
      }

      shape[key] = zodType
    }
  }

  return z.object(shape)
}

/**
 * 根据 JSON Schema 类型创建对应的 Zod 类型
 */
function createZodType(prop: any): z.ZodTypeAny {
  switch (prop.type) {
    case 'string':
      if (prop.enum) {
        return z.enum(prop.enum as [string, ...string[]])
      }
      return z.string()

    case 'number':
      return z.number()

    case 'integer':
      return z.number().int()

    case 'boolean':
      return z.boolean()

    case 'array':
      if (prop.items) {
        return z.array(createZodType(prop.items))
      }
      return z.array(z.any())

    case 'object':
      if (prop.properties) {
        return jsonSchemaToZod(prop as MCPToolDefinition['toolParams'])
      }
      return z.record(z.any())

    case 'null':
      return z.null()

    default:
      // 处理联合类型
      if (Array.isArray(prop.type)) {
        const types = prop.type.map((t: string) => createZodType({ type: t }))
        return z.union(types as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
      }
      return z.any()
  }
}

type ImageMediaType = Anthropic.Base64ImageSource['media_type']
const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
// 单张图片上限，与 ViewFile / SemaEngine.normalizeAttachments 一致
const MAX_IMAGE_BYTES = 2 * 1024 * 1024
// 单次 MCP 结果的图片预算：数量与累计解码字节数，防止多图把请求体撑爆
const MAX_IMAGES_PER_RESULT = 5
const MAX_TOTAL_IMAGE_BYTES_PER_RESULT = 8 * 1024 * 1024

function isSupportedImage(item: MCPToolResult['content'][number]): boolean {
  return item.type === 'image' && !!item.data && IMAGE_MEDIA_TYPES.has(item.mimeType ?? '')
}

type FittedImage =
  | { ok: true; data: string; mimeType: ImageMediaType; bytes: number }
  | { ok: false; reason: string }

/** 单张图片限幅：走 normalizeImage 统一归一化（大 PNG 转 JPEG、长边缩放、超限压缩），超限无法再压或解码失败时给出省略原因 */
async function fitImage(data: string, mediaType: ImageMediaType): Promise<FittedImage> {
  try {
    const normalized = await normalizeImage(Buffer.from(data, 'base64'), mediaType as Parameters<typeof normalizeImage>[1])
    return { ok: true, data: normalized.data, mimeType: normalized.media_type, bytes: normalized.bytes }
  } catch (e) {
    if (e instanceof ImageTooLargeError) {
      logWarn(`MCP 图片超出上限且无法再压: ${e.message}，已忽略`)
      return { ok: false, reason: e.message }
    }
    logWarn(`处理 MCP 图片失败，已忽略: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false, reason: 'failed to decode' }
  }
}

/**
 * 规范化 MCP 返回的图片：单张超限则压缩，单次结果受数量与累计大小预算约束，
 * 不满足的图片退化为占位文本，避免超大 base64 进入会话历史后导致后续请求持续失败
 */
async function normalizeMCPImages(result: MCPToolResult): Promise<MCPToolResult> {
  const items = result.content ?? []
  if (!items.some(isSupportedImage)) return result

  const content: MCPToolResult['content'] = []
  let imageCount = 0
  let totalBytes = 0
  for (const item of items) {
    if (!isSupportedImage(item)) {
      content.push(item)
      continue
    }
    const mediaType = item.mimeType as ImageMediaType
    const omit = (reason: string) =>
      content.push({ type: 'text', text: `[Image: ${mediaType} omitted: ${reason}]` })

    if (imageCount >= MAX_IMAGES_PER_RESULT) {
      omit(`exceeds ${MAX_IMAGES_PER_RESULT} images per result`)
      continue
    }
    const fitted = await fitImage(item.data!, mediaType)
    if (!fitted.ok) {
      omit(fitted.reason)
      continue
    }
    if (totalBytes + fitted.bytes > MAX_TOTAL_IMAGE_BYTES_PER_RESULT) {
      logWarn(`MCP 图片累计大小超出单次结果预算 ${Math.round(MAX_TOTAL_IMAGE_BYTES_PER_RESULT / 1024)}KB，已忽略`)
      omit(`exceeds ${Math.round(MAX_TOTAL_IMAGE_BYTES_PER_RESULT / 1024 / 1024)}MB total image budget per result`)
      continue
    }
    imageCount++
    totalBytes += fitted.bytes
    content.push({ type: 'image', data: fitted.data, mimeType: fitted.mimeType })
  }
  return { ...result, content }
}

function emptyResultText(result: MCPToolResult): string {
  return result.isError ? '[Error: No content returned]' : '[No content]'
}

/** 单个 content 项的纯文本表示（图片/资源为占位符），供 UI 与无图场景使用 */
function formatMCPItemText(item: MCPToolResult['content'][number]): string {
  switch (item.type) {
    case 'text':
      return item.text || ''
    case 'image':
      return `[Image: ${item.mimeType || 'unknown'}]`
    case 'resource':
      return `[Resource: ${item.mimeType || 'unknown'}]`
    default:
      return ''
  }
}

/**
 * 格式化 MCP 结果为纯文本（UI 展示用）
 */
function formatMCPResultText(result: MCPToolResult): string {
  const text = (result.content ?? [])
    .map(formatMCPItemText)
    .filter(Boolean)
    .join('\n')

  return text || emptyResultText(result)
}

/**
 * 构造发给模型的 tool_result 内容：
 * 含可识别图片时返回 text/image block 数组，图片以 base64 原样传给模型；否则返回纯文本
 */
function buildMCPResultForAssistant(result: MCPToolResult): Anthropic.ToolResultBlockParam['content'] {
  const items = result.content ?? []
  if (!items.some(isSupportedImage)) return formatMCPResultText(result)

  const blocks: Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> = []
  for (const item of items) {
    if (isSupportedImage(item)) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', data: item.data!, media_type: item.mimeType as ImageMediaType },
      })
      continue
    }
    const text = formatMCPItemText(item)
    if (text) blocks.push({ type: 'text', text })
  }
  return blocks
}

/** 提取已归一化结果中的图片 block（供后台 MCP 结束通知直传模型，不走用户 attachments） */
function extractMCPImageBlocks(result: MCPToolResult): Anthropic.ImageBlockParam[] {
  const items = result.content ?? []
  const blocks: Anthropic.ImageBlockParam[] = []
  for (const item of items) {
    if (isSupportedImage(item)) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', data: item.data!, media_type: item.mimeType as ImageMediaType },
      })
    }
  }
  return blocks
}
