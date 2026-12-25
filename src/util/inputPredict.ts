import Anthropic from '@anthropic-ai/sdk'

import { Message, UserMsg } from '../types/message'
import { queryLLM } from '../services/api/queryLLM'
import { buildUserMsg, API_ERR_PREFIX, REQ_INTERRUPT_MSG, isSyntheticAiMessage } from './message'
import { getStateManager, MAIN_AGENT_ID } from '../manager/StateManager'
import { getEventBus } from '../events/EventSystem'
import { stripReminderSys } from './autoRunContext'
import { INPUT_PREDICT_SYSTEM_PROMPT } from '../prompt/inputPredict'
import {
  COMPACT_SUMMARY_LEAD,
  COMPACT_RESUME_NOTICE,
  CONTEXT_TRUNCATED_NOTICE_LEAD,
  LATEST_USER_INSTRUCTION_NOTICE,
} from '../prompt/compact'
import { isInterruptedException } from '../types/errors'
import { logDebug } from './log'

// 单条文本上限：超出保留头尾各 500 字符、中间省略（任务在开头，提问/待决事项在末尾）
const MAX_HEAD_LEN = 500
const MAX_TAIL_LEN = 500
// 历史窗口：只取最近 N 条真实用户输入起的切片，控制 token
const RECENT_USER_TURNS = 4
// 后台任务完成通知（silent 注入）的正文前缀：历史里与真实输入同为 user 消息
const TASK_NOTIFICATION_PREFIX = '[task-notification]'

// 头尾截断：长度不超上限时原样返回
function headTail(text: string): string {
  if (text.length <= MAX_HEAD_LEN + MAX_TAIL_LEN) return text
  return `${text.slice(0, MAX_HEAD_LEN)}\n…\n${text.slice(-MAX_TAIL_LEN)}`
}

// 工具结果载体消息：含 tool_result 的合成 user 消息
function isToolResultCarrier(msg: Message): boolean {
  if (msg.type !== 'user') return false
  const content = msg.message.content
  return Array.isArray(content) && content.some(b => b.type === 'tool_result')
}

// user 消息正文：只取 text 块并剥掉 reminder-sys 包裹；无文本（如纯截图）返回空串
function userText(msg: Message): string {
  const content = msg.message.content
  if (typeof content === 'string') return stripReminderSys(content).trim()
  const text = content
    .filter(b => b.type === 'text')
    .map(b => (b as Anthropic.TextBlockParam).text)
    .join('\n')
  return stripReminderSys(text).trim()
}

type UserTurnKind =
  | 'carrier'     // 工具结果载体：不是输入，不改轮次归属
  | 'compaction'  // 压缩摘要 / 截断通知：轮内插入，不算用户输入也不另起轮次
  | 'interrupt'   // 用户中断标记：终止当前轮次并丢弃本轮未完成的回复
  | 'auto'        // 自动/系统注入（cron、goal、后台任务通知）：不属用户
  | 'human'       // 真实用户输入

function classifyUserMsg(msg: UserMsg): UserTurnKind {
  if (isToolResultCarrier(msg)) return 'carrier'
  const text = userText(msg)
  if (text === REQ_INTERRUPT_MSG) return 'interrupt'
  if (text.startsWith(COMPACT_SUMMARY_LEAD) ||
    text.startsWith(COMPACT_RESUME_NOTICE) ||
    text.startsWith(CONTEXT_TRUNCATED_NOTICE_LEAD)) return 'compaction'
  if ((msg.source && msg.source !== 'user') || text.startsWith(TASK_NOTIFICATION_PREFIX)) return 'auto'
  return 'human'
}

// 压缩摘要消息里回注的用户指令原文（LATEST_USER_INSTRUCTION_NOTICE 起头的块）：被压掉的真实用户输入
function quotedUserInstruction(msg: UserMsg): string {
  const content = msg.message.content
  if (typeof content === 'string') return ''
  for (const b of content) {
    if (b.type !== 'text') continue
    const text = stripReminderSys(b.text).trim()
    if (text.startsWith(LATEST_USER_INSTRUCTION_NOTICE)) {
      return text.slice(LATEST_USER_INSTRUCTION_NOTICE.length).trim()
    }
  }
  return ''
}

// 本轮结论：不含 tool_use 且文本非空的 assistant 消息（正常轮次即本轮最后一条回复）
function assistantConclusionText(msg: Message): string | null {
  const content = msg.message.content
  if (typeof content === 'string') {
    const text = content.trim()
    return text && !isSyntheticAiMessage(text) ? text : null
  }
  if (content.some(b => b.type === 'tool_use')) return null
  const text = content
    .filter(b => b.type === 'text')
    .map(b => (b as Anthropic.TextBlockParam).text)
    .join('\n')
    .trim()
  return text && !isSyntheticAiMessage(text) ? text : null
}

/**
 * 将会话历史压缩成一串纯 text 块，供输入预测作为上下文。
 * 只保留最近 RECENT_USER_TURNS 轮真实用户输入及其轮末文字结论：
 *  - 用户输入剥掉 reminder-sys 后整条进；自动来源/系统合成的 user 消息不进（也不占窗口）
 *  - 每轮只取最后一条无 tool_use 的 assistant 文本（结论）；中间旁白、thinking、
 *    tool_use、tool_result 全丢；自动来源轮次（cron/goal/后台通知）的结论也不进
 *  - 单条超长时保头保尾各 500 字符，中间用 … 省略
 * 本轮没有结论时返回空数组（预测无依据，不调用模型）。
 */
export function extractPredictionContext(messages: Message[]): Anthropic.TextBlockParam[] {
  // 窗口起点：倒数第 RECENT_USER_TURNS 条真实用户输入（含该条）
  let start = 0
  let seen = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.type === 'user' && classifyUserMsg(msg) === 'human') {
      seen++
      if (seen >= RECENT_USER_TURNS) { start = i; break }
    }
  }

  const blocks: Anthropic.TextBlockParam[] = []
  // 当前轮是否用户发起的轮次：自动来源轮次的结论不进上下文；同批连续输入含任意人类消息即归属人类
  let turnIsHuman = false
  // 当前是否正处于连续 user 输入批次中（遇到 assistant 或中断后置 false）
  let inInputBatch = false
  // 当前轮暂存的结论：为空表示本轮没有文字结论；推迟到轮次正常结束时再落入 blocks，遇中断则丢弃
  let turnConclusion: string | null = null

  const flushTurnConclusion = () => {
    if (!turnConclusion) return
    blocks.push({ type: 'text', text: `Assistant: ${headTail(turnConclusion)}` })
    turnConclusion = null
  }

  for (const msg of messages.slice(start)) {
    if (msg.type === 'user') {
      const kind = classifyUserMsg(msg)
      if (kind === 'carrier') continue
      if (kind === 'interrupt') {
        turnConclusion = null
        turnIsHuman = false
        inInputBatch = false
        continue
      }
      if (kind === 'compaction') {
        // 自动压缩发生在轮内，摘要之后仍是本轮回复；被压掉的最近用户指令以原文回注在摘要里，仍作为 User 行保留
        const quoted = quotedUserInstruction(msg)
        if (quoted) {
          flushTurnConclusion()
          blocks.push({ type: 'text', text: `User: ${headTail(quoted)}` })
        }
        turnIsHuman = true
        inInputBatch = false
        continue
      }
      if (!inInputBatch) {
        flushTurnConclusion()
        inInputBatch = true
        turnIsHuman = kind === 'human'
      } else if (kind === 'human') {
        turnIsHuman = true
      }
      if (kind === 'human') {
        const text = userText(msg)
        if (text) blocks.push({ type: 'text', text: `User: ${headTail(text)}` })
      }
      continue
    }

    inInputBatch = false
    if (!turnIsHuman) continue
    const conclusion = assistantConclusionText(msg)
    if (conclusion) {
      turnConclusion = conclusion
    }
  }

  // 本轮没有文字结论（异常/中断/纯工具）：没有可回应的内容，放弃本次预测
  if (!turnIsHuman || !turnConclusion) return []
  flushTurnConclusion()
  return blocks
}

// 解析输出契约：<predict>…</predict> 取内容；<none/> 或任何不合规输出均视为"不回复"
function parsePrediction(content: string): string {
  const m = content.match(/<predict>([\s\S]*?)<\/predict>/)
  return m ? m[1].trim() : ''
}

/**
 * 后台异步预测用户下一句输入，不阻塞主流程。
 * 一轮回复自然结束后调用；结果以 input:predict 事件发出，
 * prediction 为空串表示"预计不回复"（UI 据此清空提示）。
 */
export async function predictNextInputInBackground(sessionId: string): Promise<void> {
  try {
    const runtime = getStateManager().session(sessionId)
    const history = runtime.forAgent(MAIN_AGENT_ID).getMessageHistory()
    const context = extractPredictionContext(history)
    if (context.length === 0) return

    // 与 AutoRun 裁决同构：历史压缩进单条 user 消息的多个 text 块（无 tool 块），tools 传 []
    const response = await queryLLM(
      [buildUserMsg(context)],
      [{ type: 'text', text: INPUT_PREDICT_SYSTEM_PROMPT }],
      new AbortController().signal,
      [],
      {
        modelPointer: 'quick',
        disableChunkEvents: true,
        disableErrorEvents: true,
        disableThinking: true,
        sessionId,
      }
    )

    const content = response.message.content
      .filter(b => b.type === 'text')
      .map(b => (b as { type: 'text'; text: string }).text)
      .join('\n')
    if (content.startsWith(API_ERR_PREFIX)) return

    // 迟到校验：会话已进入新一轮则丢弃（新一轮结束时会重新预测）
    if (runtime.getCurrentState() !== 'idle') return

    const prediction = parsePrediction(content)
    logDebug(`[inputPredict] 预测结果: ${prediction || '<none>'}`)
    getEventBus().emit('input:predict', { prediction }, sessionId)
  } catch (error) {
    // 预测失败不影响主流程，只记录调试日志
    if (!isInterruptedException(error)) {
      logDebug(`[inputPredict] 预测失败: ${error}`)
    }
  }
}
